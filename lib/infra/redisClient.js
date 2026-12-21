import crypto from 'crypto';
import Redis from 'ioredis';
import { currentRequestId, runWithCorrelationId, logStructured } from './observability.js';

const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const SERVICE_PREFIX = process.env.REDIS_PREFIX || 'kp:';

let client = null;
let subscriber = null;
let ready = false;

const memCache = new Map();
const memHits = new Map();
const memRevoked = new Map();
const inflightCacheLoads = new Map();
const cacheStats = { hits: 0, misses: 0, coalesced: 0, invalidations: 0 };

export function getRedis() {
  if (!client && process.env.DISABLE_REDIS !== '1') {
    client = new Redis(REDIS_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
      retryStrategy: (times) => Math.min(times * 250, 4000),
    });
    client.on('ready', () => { ready = true; });
    client.on('error', (err) => {
      if (ready) console.warn('[redis] warning:', err.message);
      ready = false;
    });
    client.on('end', () => { ready = false; });
  }
  return client;
}

export async function connectRedis() {
  const r = getRedis();
  if (!r) return false;
  if (ready) return true;
  try {
    if (r.status === 'wait') await r.connect();
    await r.ping();
    ready = true;
    return true;
  } catch (err) {
    console.warn('[redis] unavailable, using safe local fallback:', err.message);
    ready = false;
    return false;
  }
}

export const isRedisReady = () => ready;

export function createRedisSubscriber(onMessage) {
  if (process.env.DISABLE_REDIS === '1') return null;
  if (!subscriber) {
    subscriber = new Redis(REDIS_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
      retryStrategy: (times) => Math.min(times * 300, 5000),
    });
    subscriber.on('error', () => {});
    if (onMessage) subscriber.on('message', onMessage);
  }
  return subscriber;
}

// ---------- Low-cost Read Caching & Stampede Protection ----------
export async function cacheGet(key) {
  const k = SERVICE_PREFIX + 'cache:' + key;
  if (ready) {
    try {
      const raw = await client.get(k);
      if (raw) {
        cacheStats.hits += 1;
        return JSON.parse(raw);
      }
      cacheStats.misses += 1;
      return null;
    } catch {}
  }
  const hit = memCache.get(k);
  if (!hit) { cacheStats.misses += 1; return null; }
  if (Date.now() > hit.exp) { memCache.delete(k); cacheStats.misses += 1; return null; }
  cacheStats.hits += 1;
  return hit.val;
}

export async function cacheSet(key, val, ttlSec = 60) {
  const k = SERVICE_PREFIX + 'cache:' + key;
  if (ready) {
    try {
      await client.set(k, JSON.stringify(val), 'EX', Math.max(1, ttlSec));
      return;
    } catch {}
  }
  if (memCache.size > 2000) memCache.clear();
  memCache.set(k, { val, exp: Date.now() + ttlSec * 1000 });
}

export async function cacheDelPrefix(prefix) {
  cacheStats.invalidations += 1;
  const fullPrefix = SERVICE_PREFIX + 'cache:' + prefix;
  for (const k of memCache.keys()) if (k.startsWith(fullPrefix)) memCache.delete(k);
  if (!ready) return;
  try {
    let cursor = '0';
    do {
      const [next, keys] = await client.scan(cursor, 'MATCH', `${fullPrefix}*`, 'COUNT', 100);
      cursor = next;
      if (keys.length) await client.del(...keys);
    } while (cursor !== '0');
  } catch {}
}

/**
 * Thundering-herd (cache stampede) protection using single-flight promise coalescing +
 * distributed Redis mutex so 500 simultaneous misses collapse into 1 DB/computation call.
 */
export async function getOrLoadWithStampedeGuard(key, ttlSec, loader, { lockTtlMs = 5000 } = {}) {
  const cached = await cacheGet(key);
  if (cached !== null) return cached;

  if (inflightCacheLoads.has(key)) {
    cacheStats.coalesced += 1;
    return inflightCacheLoads.get(key);
  }

  const p = (async () => {
    const again = await cacheGet(key);
    if (again !== null) return again;

    const lockName = `sf:${key}`;
    const tok = await acquireLock(lockName, lockTtlMs);
    if (!tok) {
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 40));
        const waited = await cacheGet(key);
        if (waited !== null) {
          cacheStats.coalesced += 1;
          return waited;
        }
      }
    }

    try {
      const fresh = await loader();
      if (fresh !== undefined) await cacheSet(key, fresh, ttlSec);
      return fresh;
    } finally {
      if (tok) await releaseLock(lockName, tok).catch(() => {});
    }
  })();

  inflightCacheLoads.set(key, p);
  try {
    return await p;
  } finally {
    if (inflightCacheLoads.get(key) === p) inflightCacheLoads.delete(key);
  }
}

export function getCacheStats() {
  const total = cacheStats.hits + cacheStats.misses;
  return {
    ...cacheStats,
    hitRatePct: total ? Math.round((cacheStats.hits / total) * 1000) / 10 : 100,
    memKeys: memCache.size,
    inflightLoads: inflightCacheLoads.size,
    redisConnected: ready,
  };
}

// ---------- Distributed Lock (Idempotency / Multi-instance safety) ----------
export async function acquireLock(name, ttlMs = 8000) {
  const token = crypto.randomBytes(8).toString('hex');
  const k = SERVICE_PREFIX + 'lock:' + name;
  if (ready) {
    try {
      const ok = await client.set(k, token, 'PX', ttlMs, 'NX');
      return ok === 'OK' ? token : null;
    } catch {}
  }
  const cur = memHits.get(k);
  if (cur && cur.exp > Date.now()) return null;
  memHits.set(k, { token, exp: Date.now() + ttlMs });
  return token;
}

export async function releaseLock(name, token) {
  const k = SERVICE_PREFIX + 'lock:' + name;
  if (ready) {
    try {
      const cur = await client.get(k);
      if (cur === token) await client.del(k);
      return;
    } catch {}
  }
  if (memHits.get(k)?.token === token) memHits.delete(k);
}

/** Runs `fn` while holding a lock, waiting for its turn. Throws a 409 if the other holder does not finish in time. */
export async function withLock(name, fn, { ttlMs = 60000, waitMs = 15000 } = {}) {
  const until = Date.now() + waitMs;
  let token = await acquireLock(name, ttlMs);
  while (!token) {
    if (Date.now() >= until) throw Object.assign(new Error('This is already being processed. Please wait a moment and refresh.'), { status: 409 });
    await new Promise((r) => setTimeout(r, 60 + Math.random() * 60));
    token = await acquireLock(name, ttlMs);
  }
  try {
    return await fn();
  } finally {
    await releaseLock(name, token).catch(() => {});
  }
}

// ---------- Stateless JWT Revocation ----------
export async function revokeTokenId(jti, ttlSec = 30 * 86400) {
  if (!jti) return;
  const k = SERVICE_PREFIX + 'revoked:' + jti;
  memRevoked.set(k, Date.now() + ttlSec * 1000);
  if (ready) {
    try { await client.set(k, '1', 'EX', Math.max(60, ttlSec)); } catch {}
  }
}

export async function isTokenRevoked(jti) {
  if (!jti) return false;
  const k = SERVICE_PREFIX + 'revoked:' + jti;
  const mem = memRevoked.get(k);
  if (mem && mem > Date.now()) return true;
  if (ready) {
    try { return (await client.exists(k)) === 1; } catch {}
  }
  return false;
}

// ---------- Balanced Rate Limiting + Temporary IP Auto-Block ----------
export function createSmartRateLimiter({
  tier = 'read',
  windowMs = 60e3,
  max = 120,
  banAfterHits = 0,
  banSeconds = 900,
  keyFn = null,
} = {}) {
  return async (req, res, next) => {
    if (process.env.BYPASS_RATE_LIMIT === '1') return next();
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const identity = keyFn ? keyFn(req) : ip;
    const baseKey = `${SERVICE_PREFIX}rl:${tier}:${identity}`;
    const banKey = `${SERVICE_PREFIX}ban:${tier}:${ip}`;

    try {
      if (ready) {
        const bannedTtl = await client.ttl(banKey);
        if (bannedTtl > 0) {
          res.setHeader('Retry-After', String(bannedTtl));
          return res.status(429).json({
            error: `Too many requests from this IP. Temporarily paused for ${Math.ceil(bannedTtl / 60)} minute(s).`,
            retryAfterSec: bannedTtl,
          });
        }
        const tx = client.multi();
        tx.incr(baseKey);
        tx.pttl(baseKey);
        const [[, count], [, pttl]] = await tx.exec();
        if (pttl < 0) await client.pexpire(baseKey, windowMs);
        const ttlSec = Math.max(1, Math.ceil((pttl > 0 ? pttl : windowMs) / 1000));
        res.setHeader('X-RateLimit-Limit', String(max));
        res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - count)));
        if (banAfterHits && count >= banAfterHits) {
          await client.set(banKey, '1', 'EX', banSeconds);
        }
        if (count > max) {
          res.setHeader('Retry-After', String(ttlSec));
          return res.status(429).json({ error: 'Too many requests. Please slow down slightly and try again.' });
        }
        return next();
      }
    } catch {}

    // In-memory fallback when Redis is unavailable
    const now = Date.now();
    const ban = memHits.get(banKey);
    if (ban && now < ban.reset) {
      const retrySec = Math.ceil((ban.reset - now) / 1000);
      res.setHeader('Retry-After', String(retrySec));
      return res.status(429).json({ error: 'Too many requests. Please wait a few minutes.' });
    }
    const cur = memHits.get(baseKey) || { n: 0, reset: now + windowMs };
    if (now > cur.reset) { cur.n = 0; cur.reset = now + windowMs; }
    cur.n++;
    memHits.set(baseKey, cur);
    if (memHits.size > 10000) for (const [k, v] of memHits) if (now > v.reset) memHits.delete(k);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - cur.n)));
    if (banAfterHits && cur.n >= banAfterHits) memHits.set(banKey, { n: 1, reset: now + banSeconds * 1000 });
    if (cur.n > max) return res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
    next();
  };
}

// ---------- Circuit Breaker, Strict Timeouts & Exponential Backoff + Jitter ----------
const KNOWN_PROVIDERS = ['razorpay', 'shiprocket', 'meta_capi', 'meta_whatsapp', 'phonepe', 'cloudinary'];
const breakers = new Map(
  KNOWN_PROVIDERS.map((p) => [p, { failures: 0, totalFailures: 0, openUntil: 0, state: 'closed', lastError: '', lastFailureAt: null }])
);

export function getCircuitState(provider) {
  const b = breakers.get(provider) || { failures: 0, totalFailures: 0, openUntil: 0, state: 'closed', lastError: '', lastFailureAt: null };
  if (b.state === 'open' && Date.now() > b.openUntil) {
    b.state = 'half-open';
    b.failures = 0;
  }
  return b;
}

export function getAllCircuitBreakers() {
  const out = {};
  for (const p of new Set([...KNOWN_PROVIDERS, ...breakers.keys()])) {
    const b = getCircuitState(p);
    out[p] = {
      state: b.state,
      consecutiveFailures: b.failures || 0,
      totalFailures: b.totalFailures || 0,
      openRemainingSec: b.state === 'open' ? Math.max(0, Math.ceil((b.openUntil - Date.now()) / 1000)) : 0,
      lastError: b.lastError || '',
      lastFailureAt: b.lastFailureAt || null,
    };
  }
  return out;
}

export function resetCircuitBreaker(provider) {
  breakers.set(provider, { failures: 0, totalFailures: 0, openUntil: 0, state: 'closed', lastError: '', lastFailureAt: null });
  return getAllCircuitBreakers()[provider];
}

export async function runWithResilience(
  provider,
  fn,
  { maxAttempts = 3, baseDelayMs = 2000, jitterMaxMs = 500, failureThreshold = 10, resetMs = 120e3, timeoutMs = 10000 } = {}
) {
  const b = getCircuitState(provider);
  if (b.state === 'open') {
    const err = new Error(`External service "${provider}" is temporarily paused after ${failureThreshold} consecutive failures (circuit open).`);
    err.circuitOpen = true;
    throw err;
  }

  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(new Error(`${provider} request timed out after ${timeoutMs}ms`)), timeoutMs) : null;
    try {
      const result = await fn({ attempt, signal: controller.signal });
      breakers.set(provider, { failures: 0, totalFailures: b.totalFailures || 0, openUntil: 0, state: 'closed', lastError: '', lastFailureAt: b.lastFailureAt || null });
      return result;
    } catch (err) {
      lastErr = err;
      const nonBreakerClientErr = err?.status && err.status >= 400 && err.status < 500 && err.status !== 429;
      if (!nonBreakerClientErr) {
        b.failures = (b.failures || 0) + 1;
        b.totalFailures = (b.totalFailures || 0) + 1;
        b.lastError = err.message || 'Unknown failure';
        b.lastFailureAt = new Date().toISOString();
        if (b.failures >= failureThreshold) {
          b.state = 'open';
          b.openUntil = Date.now() + resetMs;
          breakers.set(provider, b);
          logStructured('warn', 'circuit_breaker_opened', { provider, failures: b.failures, resetMs, error: b.lastError });
          throw err;
        }
        breakers.set(provider, b);
      } else {
        throw err;
      }
      if (attempt < maxAttempts - 1) {
        const jitter = Math.floor(Math.random() * jitterMaxMs);
        const delay = Math.min(20000, baseDelayMs * (2 ** attempt) + jitter);
        await new Promise((r) => setTimeout(r, delay));
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastErr;
}

// ---------- Persistent Redis-Backed Job Queue (ZSET + DLQ + Memory Fallback) ----------
const localQueue = [];
let workerActive = false;
let queueTimer = null;
const handlers = new Map();
const MAX_LOCAL_QUEUE = 5000;
const JOBS_KEY = `${SERVICE_PREFIX}jobs:due`;
const DLQ_KEY = `${SERVICE_PREFIX}jobs:dlq`;
const dlqListeners = [];

export function onDeadLetter(fn) {
  if (typeof fn === 'function') dlqListeners.push(fn);
}

export function registerJobHandler(type, fn) {
  handlers.set(type, fn);
  if (ready) scheduleQueueTick(50);
}

function scheduleQueueTick(delayMs = 50) {
  if (workerActive) return;
  clearTimeout(queueTimer);
  queueTimer = setTimeout(() => {
    drainQueue().catch(() => {});
  }, Math.max(15, delayMs));
  queueTimer.unref?.();
}

export async function enqueueJob(type, payload, { maxAttempts = 4, delayMs = 0, correlationId } = {}) {
  const job = {
    id: crypto.randomUUID(),
    type,
    payload,
    correlationId: correlationId || currentRequestId() || undefined,
    attempts: 0,
    maxAttempts,
    runAt: Date.now() + Math.max(0, delayMs),
  };
  if (ready) {
    try {
      await client.zadd(JOBS_KEY, String(job.runAt), JSON.stringify(job));
      scheduleQueueTick(delayMs > 0 ? Math.min(delayMs, 1000) : 15);
      return job.id;
    } catch {}
  }
  if (localQueue.length >= MAX_LOCAL_QUEUE) localQueue.shift();
  localQueue.push(job);
  scheduleQueueTick(15);
  return job.id;
}

async function runQueuedJob(job) {
  const handler = handlers.get(job.type);
  if (!handler) return;
  try {
    await runWithCorrelationId(job.correlationId || job.id, () => handler(job.payload, job));
  } catch (err) {
    job.attempts = (job.attempts || 0) + 1;
    if (job.attempts < (job.maxAttempts || 4)) {
      const jitter = Math.floor(Math.random() * 600);
      job.runAt = Date.now() + Math.min(120e3, 2000 * (2 ** (job.attempts - 1)) + jitter);
      if (ready) {
        try {
          await client.zadd(JOBS_KEY, String(job.runAt), JSON.stringify(job));
          return;
        } catch {}
      }
      if (localQueue.length < MAX_LOCAL_QUEUE) localQueue.push(job);
    } else {
      logStructured('error', 'queue_job_dlq', { type: job.type, jobId: job.id, requestId: job.correlationId, attempts: job.attempts, error: err.message });
      const dlqEntry = { ...job, failedAt: new Date().toISOString(), error: err.message };
      if (ready) {
        try {
          await client.lpush(DLQ_KEY, JSON.stringify(dlqEntry));
          await client.ltrim(DLQ_KEY, 0, 499);
        } catch {}
      }
      for (const fn of dlqListeners) {
        try { Promise.resolve(fn(dlqEntry)).catch(() => {}); } catch {}
      }
    }
  }
}

async function drainQueue() {
  if (workerActive) return;
  workerActive = true;
  try {
    if (ready) {
      let processed = 0;
      while (processed < 25) {
        const now = Date.now();
        const due = await client.zrangebyscore(JOBS_KEY, '-inf', String(now), 'LIMIT', 0, 1);
        if (!due.length) {
          const next = await client.zrange(JOBS_KEY, 0, 0, 'WITHSCORES');
          if (next.length >= 2) {
            const waitMs = Math.max(50, Math.min(15000, Number(next[1]) - now));
            workerActive = false;
            scheduleQueueTick(waitMs);
            return;
          }
          break;
        }
        const raw = due[0];
        const removed = await client.zrem(JOBS_KEY, raw);
        if (!removed) continue;
        processed++;
        try {
          await runQueuedJob(JSON.parse(raw));
        } catch {}
      }
      if (processed >= 25) {
        workerActive = false;
        scheduleQueueTick(25);
        return;
      }
    }

    while (localQueue.length) {
      const now = Date.now();
      const idx = localQueue.findIndex((j) => j.runAt <= now);
      if (idx === -1) {
        const nextAt = Math.min(...localQueue.map((j) => j.runAt));
        workerActive = false;
        scheduleQueueTick(Math.max(50, nextAt - now));
        return;
      }
      const [job] = localQueue.splice(idx, 1);
      await runQueuedJob(job);
    }
  } finally {
    workerActive = false;
  }
}

export async function getQueueStats() {
  if (ready) {
    try {
      const [pending, dlq] = await Promise.all([client.zcard(JOBS_KEY), client.llen(DLQ_KEY)]);
      return { backend: 'redis', pending, dlq };
    } catch {}
  }
  return { backend: 'memory', pending: localQueue.length, dlq: 0 };
}

export async function closeRedis() {
  clearTimeout(queueTimer);
  for (const conn of [subscriber, client]) {
    if (!conn) continue;
    try {
      if (conn.status === 'ready') await conn.quit();
      else conn.disconnect(false);
    } catch {
      try { conn.disconnect(false); } catch {}
    }
  }
  subscriber = null;
  client = null;
  ready = false;
}
