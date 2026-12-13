import crypto from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';

const requestContext = new AsyncLocalStorage();
const MAX_SAMPLES = 2000;
const latencySamples = [];
const routeStats = new Map();
let totalRequests = 0;
let totalErrors = 0;
let startedAt = Date.now();

export function currentRequestId() {
  return requestContext.getStore()?.requestId || '';
}

export function runWithCorrelationId(requestId, fn) {
  const id = String(requestId || '').trim() || crypto.randomUUID();
  return requestContext.run({ requestId: id }, fn);
}

export function logStructured(level = 'info', message = '', meta = {}) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    requestId: meta.requestId || currentRequestId() || undefined,
    msg: message,
    ...meta,
  };
  const line = JSON.stringify(entry);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else if (process.env.STRUCTURED_LOGS === '1') console.log(line);
}

function recordLatency(routeGroup, statusCode, durationMs) {
  totalRequests += 1;
  if (statusCode >= 500) totalErrors += 1;
  latencySamples.push({ ts: Date.now(), ms: durationMs, status: statusCode, route: routeGroup });
  if (latencySamples.length > MAX_SAMPLES) latencySamples.shift();

  const cur = routeStats.get(routeGroup) || { count: 0, errors: 0, samples: [] };
  cur.count += 1;
  if (statusCode >= 500) cur.errors += 1;
  cur.samples.push(durationMs);
  if (cur.samples.length > 250) cur.samples.shift();
  routeStats.set(routeGroup, cur);
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

export function computePercentiles(values = []) {
  if (!values.length) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0, avg: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: Math.round(sorted[sorted.length - 1] * 100) / 100,
    avg: Math.round((sum / sorted.length) * 100) / 100,
  };
}

function normalizeRouteGroup(method, path) {
  const clean = String(path || '/').split('?')[0];
  const parts = clean.split('/').filter(Boolean).slice(0, 3);
  return `${method} /${parts.join('/')}`;
}

export function requestObservabilityMiddleware() {
  return (req, res, next) => {
    const incomingId = String(req.headers['x-request-id'] || req.headers['x-correlation-id'] || '')
      .replace(/[^\w.-]/g, '')
      .slice(0, 64);
    const requestId = incomingId || crypto.randomUUID();
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    const startNs = process.hrtime.bigint();
    res.on('finish', () => {
      if (req.path === '/api/health') return;
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      const route = normalizeRouteGroup(req.method, req.originalUrl || req.path);
      recordLatency(route, res.statusCode, durationMs);
      if (durationMs > 1500 || res.statusCode >= 500) {
        logStructured(res.statusCode >= 500 ? 'error' : 'warn', 'http_request', {
          requestId,
          method: req.method,
          path: req.originalUrl || req.path,
          statusCode: res.statusCode,
          durationMs: Math.round(durationMs * 100) / 100,
        });
      }
    });

    requestContext.run({ requestId }, () => next());
  };
}

export function getLatencySummary() {
  const recentMs = latencySamples.map((s) => s.ms);
  const oneMinAgo = Date.now() - 60e3;
  const lastMinCount = latencySamples.filter((s) => s.ts >= oneMinAgo).length;
  const routes = [...routeStats.entries()]
    .map(([route, info]) => ({
      route,
      total: info.count,
      errors: info.errors,
      ...computePercentiles(info.samples),
    }))
    .sort((a, b) => b.p95 - a.p95)
    .slice(0, 15);

  return {
    startedAt: new Date(startedAt).toISOString(),
    uptimeSec: Math.round(process.uptime()),
    totalRequests,
    totalErrors,
    reqPerMin: lastMinCount,
    overall: computePercentiles(recentMs),
    slowestRoutes: routes,
  };
}
