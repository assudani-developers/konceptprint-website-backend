import { col, findById, update } from './db.js';
import { getRedis, isRedisReady } from './infra/redisClient.js';

const memVelocity = new Map();
const memRto = new Map();
const redisKey = (suffix) => `${process.env.REDIS_PREFIX || 'kp:'}${suffix}`;

function normPhone(raw = '') {
  const d = String(raw || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : d;
}

/**
 * Checks whether COD should be disabled for a customer based on historical RTO count
 * or rapid COD velocity (e.g., >= 3 COD orders within 10 minutes from same phone/IP).
 */
export async function assessCodEligibility({ phone = '', ip = '', email = '', user = null } = {}) {
  const cleanP = normPhone(phone || user?.phone);
  const cleanE = String(email || user?.email || '').trim().toLowerCase();

  // 1. Check historical RTOs from orders & Redis
  let rtoHits = 0;
  if (cleanP || cleanE) {
    const rtoStatuses = new Set(['rto_initiated', 'returned']);
    let orders = [];
    try { orders = col('orders') || []; } catch {}
    const prevOrders = orders.filter((o) => {
      if (o.paymentMethod !== 'cod') return false;
      const oPhone = normPhone(o.address?.phone);
      const oEmail = String(o.address?.email || '').trim().toLowerCase();
      return (cleanP && oPhone === cleanP) || (cleanE && oEmail === cleanE) || (user && o.userId === user.id);
    });
    rtoHits = prevOrders.filter((o) => rtoStatuses.has(o.status) || o.rtoFlagged).length;
  }

  if (cleanP && isRedisReady()) {
    const r = getRedis();
    const cachedRto = Number(await r?.get(redisKey(`cod:rto:${cleanP}`)).catch(() => 0)) || 0;
    rtoHits = Math.max(rtoHits, cachedRto);
  } else if (cleanP) {
    rtoHits = Math.max(rtoHits, memRto.get(cleanP) || 0);
  }

  if (rtoHits >= 2) {
    return { allowed: false, reason: 'Cash on delivery is disabled due to repeated returned COD shipments. Please pay online.' };
  }

  // 2. Check COD velocity (10-minute sliding counter: strict 3/10m per phone, 10/10m per IP for office/NAT safety)
  const checks = [
    cleanP ? { k: `phone:${cleanP}`, max: 3 } : null,
    ip ? { k: `ip:${ip}`, max: 10 } : null,
  ].filter(Boolean);
  for (const { k, max } of checks) {
    let count = 0;
    if (isRedisReady()) {
      count = Number(await getRedis()?.get(redisKey(`cod:vel:${k}`)).catch(() => 0)) || 0;
    } else {
      const entry = memVelocity.get(k);
      if (entry && Date.now() - entry.at < 10 * 60e3) count = entry.count;
    }
    if (count >= max) {
      return { allowed: false, reason: 'Multiple rapid COD orders detected. Prepaid online payment is required for this order.' };
    }
  }

  return { allowed: true };
}

export async function recordCodVelocity({ phone = '', ip = '' } = {}) {
  const cleanP = normPhone(phone);
  const keys = [cleanP ? `phone:${cleanP}` : '', ip ? `ip:${ip}` : ''].filter(Boolean);
  for (const k of keys) {
    if (isRedisReady()) {
      const r = getRedis();
      if (r) {
        const key = redisKey(`cod:vel:${k}`);
        const n = await r.incr(key).catch(() => 0);
        if (n === 1) await r.expire(key, 600).catch(() => {});
      }
    } else {
      const cur = memVelocity.get(k);
      if (cur && Date.now() - cur.at < 10 * 60e3) cur.count += 1;
      else memVelocity.set(k, { count: 1, at: Date.now() });
    }
  }
}

export async function recordRtoEvent(order) {
  if (!order) return;
  const cleanP = normPhone(order.address?.phone);
  update('orders', order.id, { rtoFlagged: true });
  if (order.userId) {
    const u = findById('users', order.userId);
    if (u) update('users', u.id, { rtoCount: (Number(u.rtoCount) || 0) + 1 });
  }
  if (cleanP) {
    if (isRedisReady()) {
      const r = getRedis();
      if (r) {
        const key = redisKey(`cod:rto:${cleanP}`);
        await r.incr(key).catch(() => {});
        await r.expire(key, 180 * 86400).catch(() => {});
      }
    } else {
      memRto.set(cleanP, (memRto.get(cleanP) || 0) + 1);
    }
  }
}
