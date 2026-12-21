// Admin: Shiprocket connection, shipments desk and per-order courier actions.
// Mounted inside routes/admin.js (after requireAdmin and the role check).
import { Router } from 'express';
import { col, findById, getSettings } from '../lib/db.js';
import {
  assignAwb, couriersForOrder, listPickupLocations, parcelFor, resetShiprocketSession, schedulePickup, shipmentDocument,
  cancelShiprocketOrder, shiprocketConfigured, shiprocketWebhookSecret, trackAwb, trackingLink, walletBalance,
} from '../lib/shiprocket.js';
import {
  activeCouriers, addPickupLocation, answerNdr, assignReturnAwb, BULK_KINDS, bulkDocument, changePickup, createReturn, discrepancies, isDay, listNdr, rates, reassignCourier, reschedulePickup, returnCouriers, statement, updateDeliveryAddress,
} from '../lib/shiprocketOps.js';
import { withLock } from '../lib/infra/redisClient.js';
import { applyCourierUpdate, applyReturnUpdate, cancelShipmentFor, createShipmentFor, saveOrder, syncActiveShipments } from '../lib/shipments.js';

const r = Router();

// Shiprocket's own 401/403 must not reach the panel as 401: that would log the admin out.
const run = (fn) => async (req, res) => {
  try { res.json(await fn(req)); } catch (e) {
    const status = [400, 404, 409, 422].includes(e.status) ? e.status : e.status === 501 ? 400 : 502;
    res.status(status).json({ error: e.message || 'Shiprocket did not answer. Try again.' });
  }
};
const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const orderOf = (req) => findById('orders', req.params.id) || (() => { throw bad('Order not found', 404); })();
const parcelInput = (b = {}) => {
  const limits = { weight: 200, length: 300, breadth: 300, height: 300 };
  const out = {};
  for (const [k, max] of Object.entries(limits)) {
    if (b[k] === undefined || b[k] === '') continue;
    const n = Number(b[k]);
    if (!(n > 0) || n > max) throw bad(`Enter a ${k} between 0 and ${max} ${k === 'weight' ? 'kg' : 'cm'}.`);
    out[k] = n;
  }
  return out;
};

r.get('/shipping/status', run(async () => {
  const st = getSettings();
  return {
    configured: shiprocketConfigured(),
    webhookReady: Boolean(shiprocketWebhookSecret()),
    webhookUrl: `${(process.env.PUBLIC_API_URL || 'https://konceptwebsite.piyushassudani.in').replace(/\/$/, '')}/api/shipping/courier-updates`,
    autoCreate: st.shiprocketAutoCreate !== false,
    pickup: st.shiprocketPickup || process.env.SHIPROCKET_PICKUP || 'Primary',
  };
}));

// Logs in with the saved credentials and checks that the chosen pickup address exists.
r.post('/shipping/test', run(async () => {
  if (!shiprocketConfigured()) throw bad('Save the Shiprocket API user email and password first.');
  await resetShiprocketSession();
  const pickups = await listPickupLocations();
  const wallet = await walletBalance().catch(() => null);
  const wanted = getSettings().shiprocketPickup || process.env.SHIPROCKET_PICKUP || 'Primary';
  return { ok: true, pickups, wallet, pickup: wanted, pickupFound: pickups.some((p) => p.name === wanted) };
}));
r.get('/shipping/wallet', run(async () => ({ balance: shiprocketConfigured() ? await walletBalance() : null })));

const stage = (o) => {
  if (['cancelled', 'delivered', 'returned', 'return_requested'].includes(o.status)) return o.status === 'delivered' ? 'delivered' : o.status === 'returned' ? 'returned' : null;
  if (o.status === 'rto_initiated') return 'rto';
  if (o.status === 'shipped') return o.ndr ? 'ndr' : 'transit';
  if (o.status === 'placed') return null;
  if (o.trackingId) return 'ready';
  return o.shiprocketOrderId ? 'courier' : 'create';
};
r.get('/shipping/orders', run(async () => {
  const counts = {};
  const rows = [];
  for (const o of col('orders')) {
    const s = stage(o);
    if (!s) continue;
    counts[s] = (counts[s] || 0) + 1;
    if (['delivered', 'returned'].includes(s) && counts[s] > 100) continue;
    rows.push({
      id: o.id, number: o.number, createdAt: o.createdAt, status: o.status, stage: s, total: o.total, amountDue: o.amountDue, paymentMethod: o.paymentMethod, paymentStatus: o.paymentStatus,
      name: o.address?.name || '', phone: o.address?.phone || '', city: o.address?.city || '', state: o.address?.state || '', pincode: o.address?.pincode || '',
      units: (o.items || []).reduce((a, i) => a + (Number(i.qty) || 0), 0), courier: o.courier || '', trackingId: o.trackingId || '', trackingUrl: o.trackingUrl || '',
      shiprocketOrderId: o.shiprocketOrderId || null, ndrAnswer: o.ndrAnswer || null, courierStatus: o.courierStatus || '', courierEtd: o.courierEtd || '', pickup: o.pickup || null, courierSyncedAt: o.courierSyncedAt || null,
    });
  }
  return { rows, counts };
}));
r.post('/shipping/sync', run(async () => {
  if (!shiprocketConfigured()) throw bad('Connect Shiprocket first.');
  return { ok: true, checked: await syncActiveShipments(10) };
}));

r.get('/orders/:id/shiprocket', run(async (req) => {
  const o = orderOf(req);
  return { configured: shiprocketConfigured(), parcel: parcelFor(o), pickup: getSettings().shiprocketPickup || process.env.SHIPROCKET_PICKUP || 'Primary' };
}));
r.post('/orders/:id/shiprocket', run(async (req) => {
  const o = orderOf(req);
  if (o.status === 'placed') throw bad('Confirm the order before creating its shipment.');
  const order = await createShipmentFor(o.id, { parcel: parcelInput(req.body), interactive: true });
  return { ok: true, order };
}));
r.post('/orders/:id/shiprocket/couriers', run(async (req) => {
  const o = orderOf(req);
  if (!shiprocketConfigured()) throw bad('Connect Shiprocket first.');
  return { couriers: await couriersForOrder(o, parcelFor(o, parcelInput(req.body))) };
}));
const guard = (id, fn) => withLock(`courier:${id}`, fn, { ttlMs: 90000, waitMs: 30000 });
const gone = ['shipped', 'delivered', 'rto_initiated', 'returned', 'cancelled', 'return_requested'];
const notGone = (o) => { if (gone.includes(o.status)) throw bad('The parcel is already with the courier or the order is closed.', 409); return o; };
// Booking a courier takes money from the Shiprocket wallet, so one parcel is booked by one request at a time.
const bookCourier = (id, courierId) => guard(id, async () => {
  const o = notGone(needShipment(findById('orders', id) || (() => { throw bad('Order not found', 404); })()));
  if (o.trackingId) throw bad('This parcel already has a tracking number.', 409);
  const a = await assignAwb(o.shiprocketShipmentId, courierId);
  return saveOrder(o.id, { trackingId: a.awb, courier: a.courier, courierId: a.courierId, courierFreight: a.freight, trackingUrl: trackingLink(a.awb) });
});
const bookPickup = (id, date) => guard(id, async () => {
  const o = notGone(needShipment(findById('orders', id) || (() => { throw bad('Order not found', 404); })()));
  if (!o.trackingId) throw bad('Assign a courier first.');
  if (o.pickup && !date) throw bad('Pickup is already requested. Choose a date to move it.', 409);
  // A first request must exist before Shiprocket accepts a new date for it.
  const pickup = o.pickup ? await reschedulePickup(o.shiprocketShipmentId, date) : await schedulePickup(o.shiprocketShipmentId);
  return saveOrder(o.id, { pickup: { ...pickup, requestedAt: new Date().toISOString() } });
});
const needShipment = (o) => { if (!o.shiprocketShipmentId) throw bad('Create the shipment first.'); return o; };
r.post('/orders/:id/shiprocket/awb', run(async (req) => {
  return { ok: true, order: await bookCourier(req.params.id, Number(req.body.courierId) || undefined) };
}));
r.post('/orders/:id/shiprocket/pickup', run(async (req) => {
  if (req.body.date && !isDay(req.body.date)) throw bad('Choose a pickup date.');
  return { ok: true, order: await bookPickup(req.params.id, req.body.date) };
}));
r.post('/orders/:id/shiprocket/document', run(async (req) => {
  const o = needShipment(orderOf(req));
  const kind = String(req.body.kind || '');
  if (![...BULK_KINDS, 'invoice'].includes(kind)) throw bad('Unknown document.');
  if (kind !== 'invoice' && !o.trackingId) throw bad('Assign a courier first.');
  return { url: kind === 'labelInvoice' ? await bulkDocument([o], kind) : await shipmentDocument(o, kind) };
}));
r.post('/orders/:id/shiprocket/track', run(async (req) => {
  const o = orderOf(req);
  if (!o.trackingId) throw bad('This order has no tracking number yet.');
  const t = await trackAwb(o.trackingId, { interactive: true });
  if (!t.status) throw bad(t.error || 'No scans yet. The courier updates this after pickup.', 422);
  return { ok: true, order: (await applyCourierUpdate(o, { ...t, awb: o.trackingId })).order };
}));
r.post('/orders/:id/shiprocket/cancel', run(async (req) => guard(req.params.id, async () => {
  const o = orderOf(req);
  if (!o.shiprocketOrderId) throw bad('There is no Shiprocket shipment on this order.');
  return { ok: true, order: await cancelShipmentFor(o.id, { interactive: true }) };
})));


// ---------- Address, pickup point, courier change ----------
r.put('/orders/:id/address', run(async (req) => guard(req.params.id, async () => {
  const o = notGone(orderOf(req));
  const b = req.body || {};
  const t = (k, n) => String(b[k] ?? o.address?.[k] ?? '').trim().slice(0, n);
  const address = { ...o.address, name: t('name', 80), phone: t('phone', 20), line1: t('line1', 200), line2: t('line2', 200), city: t('city', 60), pincode: t('pincode', 6) };
  if (address.name.length < 2 || address.line1.length < 5 || address.city.length < 2) throw bad('Enter the name, full address, and city.');
  if (!/^[6-9]\d{9}$/.test(address.phone.replace(/\D/g, '').slice(-10))) throw bad('Enter a valid 10-digit phone number.');
  if (!/^[1-9]\d{5}$/.test(address.pincode)) throw bad('Enter a valid 6-digit pincode.');
  if (o.trackingId && address.pincode !== o.address?.pincode) throw bad('A courier is already booked for the old pincode. Cancel the shipment first, then change the address.', 409);
  if (o.shiprocketOrderId) await updateDeliveryAddress({ ...o, address });
  return { ok: true, order: await saveOrder(o.id, { address }) };
})));
r.post('/orders/:id/shiprocket/pickup-location', run(async (req) => guard(req.params.id, async () => {
  const o = notGone(needShipment(orderOf(req)));
  if (o.trackingId) throw bad('A courier is already booked from the old pickup address. Cancel the shipment first.', 409);
  const name = String(req.body.name || '').trim();
  if (!(await listPickupLocations()).some((p) => p.name === name)) throw bad('Choose a pickup address from the list.');
  await changePickup(o.shiprocketOrderId, name);
  return { ok: true, order: await saveOrder(o.id, { pickupLocation: name }) };
})));
r.post('/orders/:id/shiprocket/reassign', run(async (req) => guard(req.params.id, async () => {
  const o = notGone(needShipment(orderOf(req)));
  if (!o.trackingId) throw bad('Assign a courier first.');
  const courierId = Number(req.body.courierId);
  if (!courierId) throw bad('Choose the new courier.');
  if (courierId === Number(o.courierId)) throw bad('This courier is already booked.');
  const a = await reassignCourier(o.shiprocketShipmentId, courierId);
  // The old pickup belonged to the old courier.
  return { ok: true, order: await saveOrder(o.id, { trackingId: a.awb, courier: a.courier, courierId: a.courierId, courierFreight: a.freight, trackingUrl: trackingLink(a.awb), pickup: null, courierStatus: '', courierEtd: '', courierScans: [] }) };
})));

// ---------- Failed deliveries ----------
r.get('/shipping/ndr', run(async () => {
  const orders = col('orders');
  const byAwb = new Map(orders.filter((o) => o.trackingId).map((o) => [o.trackingId, o]));
  const list = shiprocketConfigured() ? await listNdr() : [];
  const seen = new Set(list.map((x) => x.awb));
  const local = orders.filter((o) => o.ndr && o.status === 'shipped' && !seen.has(o.trackingId))
    .map((o) => ({ awb: o.trackingId, orderNumber: o.number, name: o.address?.name || '', phone: o.address?.phone || '', courier: o.courier || '', reason: o.courierStatus || '', attempts: 0, raisedAt: o.courierSyncedAt || '', status: 'UNDELIVERED' }));
  return { rows: [...list, ...local].map((x) => { const o = byAwb.get(x.awb); return { ...x, orderId: o?.id || null, orderNumber: o?.number || x.orderNumber, answer: o?.ndrAnswer || null, amountDue: o?.paymentMethod === 'cod' ? o.amountDue || 0 : 0 }; }) };
}));
r.post('/orders/:id/shiprocket/ndr', run(async (req) => guard(req.params.id, async () => {
  const o = orderOf(req);
  if (!o.trackingId || o.status !== 'shipped' || !o.ndr) throw bad('This parcel has no failed delivery to answer.', 409);
  if (o.ndrAnswer) throw bad('This failed delivery is already answered. Wait for the next attempt.', 409);
  const { action, comments, phone, address1, address2, date } = req.body || {};
  await answerNdr(o.trackingId, { action, comments, phone, address1, address2, date });
  return { ok: true, order: await saveOrder(o.id, { ndrAnswer: { action, date: action === 're-attempt' && isDay(date) ? date : '', comments: String(comments || '').slice(0, 200), at: new Date().toISOString(), by: req.admin.name } }) };
})));

// ---------- Return pickup from the customer ----------
const returnOf = (o) => { if (!o.returnShipment) throw bad('Create the return pickup first.'); return o.returnShipment; };
r.post('/orders/:id/shiprocket/return', run(async (req) => guard(req.params.id, async () => {
  const o = orderOf(req);
  if (!shiprocketConfigured()) throw bad('Connect Shiprocket first.');
  if (!['delivered', 'return_requested'].includes(o.status)) throw bad('Only a delivered order can be picked up from the customer.');
  if (o.returnShipment) throw bad('A return pickup already exists for this order.', 409);
  const items = (Array.isArray(req.body.items) ? req.body.items : []).map((x) => ({ item: o.items[Number(x.index)], qty: Math.floor(Number(x.qty)) })).filter((x) => x.item && x.qty > 0);
  if (!items.length) throw bad('Choose at least one item to collect.');
  if (new Set(items.map((x) => x.item)).size !== items.length || items.some((x) => x.qty > x.item.qty)) throw bad('The quantity is more than the customer received.');
  const places = await listPickupLocations();
  const wanted = req.body.location || getSettings().shiprocketPickup || process.env.SHIPROCKET_PICKUP || 'Primary';
  const warehouse = places.find((p) => p.name === wanted);
  if (!warehouse) throw bad('The address that receives returns was not found in Shiprocket. Choose a pickup address in Integrations.');
  const attempt = (Number(o.returnAttempt) || 0) + 1;
  const parcel = parcelFor({ ...o, items: items.map((x) => ({ ...x.item, qty: x.qty })), shipPackage: null }, parcelInput(req.body));
  const made = await createReturn(o, items, { parcel, warehouse, reason: req.body.reason || 'Product damaged, but shipping box OK', attempt });
  const at = new Date().toISOString();
  return {
    ok: true,
    order: await saveOrder(o.id, {
      returnAttempt: attempt,
      returnShipment: { ...made, number: `${o.number}-RET${attempt > 1 ? attempt : ''}`, items: items.map((x) => ({ productId: x.item.productId, name: x.item.name, qty: x.qty })), parcel, status: 'Created', createdAt: at },
      ...(o.status === 'delivered' ? { status: 'return_requested', timeline: [...(o.timeline || []), { status: 'return_requested', at, note: 'Return pickup created' }] } : {}),
    }),
  };
})));
r.post('/orders/:id/shiprocket/return/couriers', run(async (req) => {
  const o = orderOf(req);
  return { couriers: await returnCouriers(o, returnOf(o).parcel) };
}));
r.post('/orders/:id/shiprocket/return/awb', run(async (req) => guard(req.params.id, async () => {
  const o = orderOf(req);
  const ret = returnOf(o);
  if (ret.awb) throw bad('A courier is already booked for this return.', 409);
  const a = await assignReturnAwb(ret.shipmentId, Number(req.body.courierId) || undefined);
  return { ok: true, order: await saveOrder(o.id, { returnShipment: { ...ret, ...a, status: 'Pickup booked', trackingUrl: trackingLink(a.awb) } }) };
})));
r.post('/orders/:id/shiprocket/return/track', run(async (req) => {
  const o = orderOf(req);
  if (!returnOf(o).awb) throw bad('Book a courier for this return first.');
  const t = await trackAwb(o.returnShipment.awb, { interactive: true });
  if (!t.status) throw bad(t.error || 'No scans yet.', 422);
  return { ok: true, order: await applyReturnUpdate(o, t) };
}));
r.post('/orders/:id/shiprocket/return/cancel', run(async (req) => guard(req.params.id, async () => {
  const o = orderOf(req);
  const ret = returnOf(o);
  if (ret.arrivedAt || /PICKED|TRANSIT|DELIVER/i.test(ret.status || '')) throw bad('The courier already has this return.', 409);
  await cancelShiprocketOrder(ret.orderId, { interactive: true });
  return { ok: true, order: await saveOrder(o.id, { returnShipment: null }) };
})));

// ---------- Many parcels at once ----------
const pickOrders = (req, max) => {
  const ids = [...new Set((Array.isArray(req.body.ids) ? req.body.ids : []).map(String))];
  if (!ids.length) throw bad('Choose at least one order.');
  if (ids.length > max) throw bad(`Choose up to ${max} orders at a time.`);
  return ids.map((id) => findById('orders', id)).filter(Boolean);
};
// One order failing must not hide what happened to the others.
const each = async (list, fn) => {
  const results = [];
  for (const o of list) {
    try { results.push({ id: o.id, number: o.number, ok: true, ...(await fn(o)) }); } catch (e) { results.push({ id: o.id, number: o.number, ok: false, error: e.message }); }
  }
  return { results, done: results.filter((x) => x.ok).length, failed: results.filter((x) => !x.ok).length };
};
r.post('/shipping/bulk/create', run(async (req) => each(pickOrders(req, 25), async (o) => {
  if (o.status === 'placed') throw bad('Confirm the order first.');
  await createShipmentFor(o.id, { interactive: true });
})));
// Shows the price of every booking first; nothing is booked here.
r.post('/shipping/bulk/quote', run(async (req) => each(pickOrders(req, 25), async (o) => {
  needShipment(o);
  if (o.trackingId) throw bad('Already has a courier.');
  const list = await couriersForOrder(o, parcelFor(o));
  const usable = o.paymentMethod === 'cod' && o.amountDue > 0 ? list.filter((c) => c.cod) : list;
  const c = (req.body.prefer === 'recommended' && usable.find((x) => x.recommended)) || usable[0];
  if (!c) throw bad(`No courier serves ${o.address?.pincode}.`);
  return { courierId: c.id, courier: c.name, rate: c.rate, etd: c.etd };
})));
r.post('/shipping/bulk/book', run(async (req) => {
  const chosen = new Map((Array.isArray(req.body.items) ? req.body.items : []).map((x) => [String(x.id), Number(x.courierId)]));
  req.body.ids = [...chosen.keys()];
  return each(pickOrders(req, 25), async (o) => {
    if (!chosen.get(o.id)) throw bad('No courier chosen.');
    const out = await bookCourier(o.id, chosen.get(o.id));
    return { awb: out.trackingId, courier: out.courier };
  });
}));
r.post('/shipping/bulk/pickup', run(async (req) => each(pickOrders(req, 25), async (o) => ({ date: (await bookPickup(o.id)).pickup.date }))));
r.post('/shipping/bulk/document', run(async (req) => {
  const kind = String(req.body.kind || '');
  if (!BULK_KINDS.includes(kind)) throw bad('Unknown document.');
  const list = pickOrders(req, 100);
  const ready = list.filter((o) => o.shiprocketShipmentId && (o.trackingId || kind === 'invoice'));
  if (!ready.length) throw bad('None of these orders has a courier yet.');
  return { url: await bulkDocument(ready, kind), included: ready.length, skipped: list.length - ready.length };
}));

// ---------- Account ----------
const connected = () => { if (!shiprocketConfigured()) throw bad('Connect Shiprocket first.'); };
const manager = (req, res, next) => (['owner', 'manager'].includes(req.admin.role || 'owner') ? next() : res.status(403).json({ error: 'Your staff role cannot do this. Ask the store owner.' }));
r.get('/shipping/pickups', run(async () => { connected(); return { pickups: await listPickupLocations() }; }));
r.post('/shipping/pickups', manager, run(async (req) => { connected(); return { pickups: await addPickupLocation(req.body) }; }));
r.post('/shipping/rates', run(async (req) => { connected(); return { couriers: await rates(req.body || {}) }; }));
r.get('/shipping/statement', manager, run(async (req) => { connected(); return { rows: await statement({ page: Math.max(1, Number(req.query.page) || 1), from: req.query.from, to: req.query.to }) }; }));
r.get('/shipping/discrepancies', manager, run(async () => { connected(); return { rows: await discrepancies() }; }));
r.get('/shipping/couriers', run(async () => { connected(); return { couriers: await activeCouriers() }; }));

export default r;
