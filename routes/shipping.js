import { Router } from 'express';
import crypto from 'crypto';
import { checkPincodeServiceability, shiprocketWebhookSecret } from '../lib/shiprocket.js';
import { col } from '../lib/db.js';
import { applyCourierUpdate, applyReturnUpdate, findOrderForCourier } from '../lib/shipments.js';
import { rateLimit } from '../lib/rateLimit.js';

const r = Router();

r.get('/serviceability', rateLimit({ tier: 'pin', windowMs: 60e3, max: 60 }), async (req, res) => {
  const pincode = String(req.query.pincode || '').trim();
  const cod = req.query.cod === '1' || req.query.cod === 'true';
  const weight = Number(req.query.weight) || 0.5;
  const result = await checkPincodeServiceability({ pincode, weight, cod });
  res.status(result.error ? 400 : 200).json(result);
});

// Courier tracking webhook. Shiprocket refuses webhook URLs containing "shiprocket", "sr" or "kr",
// so register /api/shipping/courier-updates there; the older path stays for compatibility.
r.post(['/courier-updates', '/shiprocket/webhook'], async (req, res, next) => {
  try {
    // Without a token anyone could mark orders delivered, so an unset token refuses everything.
    const a = Buffer.from(shiprocketWebhookSecret(), 'utf8');
    const b = Buffer.from(String(req.headers['x-api-key'] || ''), 'utf8');
    if (!a.length || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ ok: false, error: 'Invalid webhook token' });
    }
    const body = req.body || {};
    const awb = String(body.awb || body.awb_code || '').trim();
    const returning = col('orders').find((o) => o.returnShipment && ((awb && o.returnShipment.awb === awb) || o.returnShipment.number === String(body.order_id || '')));
    if (returning) {
      await applyReturnUpdate(returning, { status: body.current_status || body.shipment_status || '', awb, courier: String(body.courier_name || '').trim(), etd: body.etd || '' });
      return res.json({ ok: true, orderId: returning.id, status: returning.status });
    }
    const order = findOrderForCourier({ orderNumber: String(body.order_id || ''), awb });
    // Always 200 for unknown orders, including the test call Shiprocket makes when the URL is saved.
    if (!order) return res.json({ ok: true, ignored: 'order_not_found' });
    // A late scan for a cancelled, replaced shipment must not touch the current one.
    if (awb && order.trackingId && awb !== order.trackingId) return res.json({ ok: true, ignored: 'old_awb' });
    const scans = Array.isArray(body.scans)
      ? body.scans.slice(-30).reverse().map((x) => ({ at: String(x.date || ''), activity: String(x.activity || x['sr-status-label'] || '').slice(0, 200), location: String(x.location || '').slice(0, 120) }))
      : undefined;
    const out = await applyCourierUpdate(order, {
      status: body.current_status || body.shipment_status || body.status || '', awb, courier: String(body.courier_name || '').trim(), etd: body.etd || '', scans,
    });
    res.json({ ok: true, orderId: order.id, status: out.order.status });
  } catch (err) { next(err); }
});

export default r;
