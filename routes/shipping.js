import { Router } from 'express';
import crypto from 'crypto';
import { col, findById, update, upsertRowDirect, getSettings } from '../lib/db.js';
import { checkPincodeServiceability, shiprocketWebhookSecret } from '../lib/shiprocket.js';
import { canTransitionOrderStatus } from '../lib/orderStateMachine.js';
import { recordRtoEvent } from '../lib/codShield.js';
import { rateLimit } from '../lib/rateLimit.js';
import { enqueueJob } from '../lib/infra/redisClient.js';
import { emitRealtime } from '../lib/infra/realtime.js';

const r = Router();

r.get('/serviceability', rateLimit({ tier: 'pin', windowMs: 60e3, max: 60 }), async (req, res) => {
  const pincode = String(req.query.pincode || '').trim();
  const cod = req.query.cod === '1' || req.query.cod === 'true';
  const weight = Number(req.query.weight) || 0.5;
  const result = await checkPincodeServiceability({ pincode, weight, cod });
  res.status(result.error ? 400 : 200).json(result);
});

// Shiprocket tracking, NDR & RTO webhook
r.post('/shiprocket/webhook', async (req, res) => {
  const expected = shiprocketWebhookSecret();
  if (expected) {
    const provided = String(req.headers['x-api-key'] || '');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(provided, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ ok: false, error: 'Invalid webhook secret' });
    }
  }

  const body = req.body || {};
  const orderNumber = String(body.order_id || '').trim();
  const awb = String(body.awb || body.awb_code || '').trim();
  const srStatus = String(body.current_status || body.status || '').trim().toUpperCase();
  const courier = String(body.courier_name || '').trim();

  const order = (orderNumber && col('orders').find((o) => o.number === orderNumber || o.id === orderNumber))
    || (awb && col('orders').find((o) => o.trackingId === awb))
    || null;

  if (!order) return res.json({ ok: true, ignored: 'order_not_found' });

  let nextStatus = null;
  if (/DELIVERED/.test(srStatus) && !/RTO/.test(srStatus)) nextStatus = 'delivered';
  else if (/RTO DELIVERED|RTO_DELIVERED/.test(srStatus)) nextStatus = 'returned';
  else if (/RTO|UNDELIVERED|NDR/.test(srStatus)) nextStatus = 'rto_initiated';
  else if (/SHIPPED|IN TRANSIT|OUT FOR DELIVERY|PICKED UP/.test(srStatus)) nextStatus = 'shipped';

  const patch = {};
  if (awb && !order.trackingId) patch.trackingId = awb;
  if (courier && !order.courier) patch.courier = courier;

  if (nextStatus && nextStatus !== order.status) {
    if (!canTransitionOrderStatus(order.status, nextStatus)) {
      return res.json({ ok: true, ignored: `transition_blocked:${order.status}->${nextStatus}` });
    }
    patch.status = nextStatus;
    patch.timeline = [
      ...(order.timeline || []),
      { status: nextStatus, at: new Date().toISOString(), note: `Shiprocket: ${srStatus}${awb ? ` (${awb})` : ''}` },
    ];
  }

  if (Object.keys(patch).length) {
    const updated = update('orders', order.id, patch);
    await upsertRowDirect('orders', updated).catch(() => {});
    emitRealtime(`order:${order.id}`, 'order:updated', { id: order.id, status: updated.status, timeline: updated.timeline });
    emitRealtime('admins', 'order:updated', { id: order.id, status: updated.status });
  }

  // RTO / Return handling: restock inventory once and record RTO strike for COD shield
  if (nextStatus === 'rto_initiated' || nextStatus === 'returned') {
    await recordRtoEvent(findById('orders', order.id));
  }
  if (nextStatus === 'returned' && !order.stockRestored) {
    const fresh = findById('orders', order.id);
    if (fresh && !fresh.stockRestored) {
      for (const l of fresh.items || []) {
        const p = findById('products', l.productId);
        if (p?.trackStock) {
          const nextStock = (Number(p.stock) || 0) + (Number(l.qty) || 0);
          update('products', p.id, { stock: nextStock });
        }
      }
      update('orders', fresh.id, { stockRestored: true });
    }
  }
  if (/NDR|UNDELIVERED|RTO/.test(srStatus)) {
    const adminEmail = getSettings().email;
    if (adminEmail) {
      enqueueJob('mail', {
        to: adminEmail,
        subject: `[Logistics Alert] ${srStatus} on ${order.number}`,
        text: `Order ${order.number} (${order.address?.name}, ${order.address?.phone}) reported ${srStatus} from Shiprocket${awb ? ` (AWB ${awb})` : ''}.`,
      });
    }
  }

  res.json({ ok: true, orderId: order.id, status: nextStatus || order.status });
});

export default r;
