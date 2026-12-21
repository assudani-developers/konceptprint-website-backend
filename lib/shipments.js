// Shipment state on an order: created at Shiprocket -> courier + AWB -> pickup -> scans -> delivered / RTO.
// The webhook, the tracking poll and the admin buttons all go through here.
import { col, findById, getSettings, update, upsertRowDirect } from './db.js';
import { recordRtoEvent } from './codShield.js';
import { acquireLock, enqueueJob, releaseLock } from './infra/redisClient.js';
import { notifyCustomer } from './notify.js';
import { adjustStock } from './stock.js';
import { cancelShiprocketOrder, createShiprocketShipment, parcelFor, shiprocketConfigured, trackAwb, trackAwbs, trackingLink } from './shiprocket.js';

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

/** Translates a courier status text into an order status and flags. */
export function mapCourierStatus(raw = '') {
  const s = String(raw).toUpperCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return { status: null };
  const failedAttempt = /UNDELIVERED|\bNDR\b|DELIVERY FAILED|NOT DELIVERED/.test(s);
  if (/\bRTO\b|RETURN TO ORIGIN/.test(s)) {
    return { status: /\bDELIVERED\b/.test(s) && !failedAttempt ? 'returned' : 'rto_initiated' };
  }
  // The courier will try again after a failed attempt, so the order stays "shipped".
  if (failedAttempt) return { status: 'shipped', ndr: true };
  if (/\bLOST\b|DAMAGED|DESTROYED/.test(s)) return { status: null, problem: true };
  if (/CANCEL/.test(s)) return { status: null, cancelled: true };
  if (/\bDELIVERED\b/.test(s)) return { status: 'delivered' };
  if (/\bSHIPPED\b|IN TRANSIT|OUT FOR DELIVERY|PICKED UP|REACHED/.test(s)) return { status: 'shipped' };
  return { status: null };
}

// What a courier scan may change. It reports what physically happened, so it can skip studio stages
// (someone forgot to press "Printing"), but it never reopens a finished or cancelled order.
const COURIER_FROM = {
  shipped: ['placed', 'confirmed', 'designing', 'printing'],
  delivered: ['placed', 'confirmed', 'designing', 'printing', 'shipped', 'rto_initiated'],
  rto_initiated: ['placed', 'confirmed', 'designing', 'printing', 'shipped'],
  returned: ['shipped', 'rto_initiated', 'printing', 'confirmed', 'designing', 'placed'],
};

export async function saveOrder(id, patch) {
  const out = update('orders', id, patch);
  await upsertRowDirect('orders', out).catch(() => {});
  return out;
}

export function findOrderForCourier({ orderNumber = '', awb = '' }) {
  const num = String(orderNumber).trim().replace(/-R\d+$/i, '');
  return (num && col('orders').find((o) => o.number === num || o.id === num))
    || (awb && col('orders').find((o) => o.trackingId === awb))
    || null;
}

export async function applyCourierUpdate(order, { status = '', awb = '', courier = '', etd = '', scans } = {}) {
  const text = String(status).trim();
  const map = mapCourierStatus(text);
  const patch = { courierSyncedAt: new Date().toISOString() };
  if (awb && !order.trackingId) Object.assign(patch, { trackingId: awb, trackingUrl: order.trackingUrl || trackingLink(awb) });
  if (courier && !order.courier) patch.courier = courier;
  if (etd) patch.courierEtd = String(etd).slice(0, 40);
  if (Array.isArray(scans)) patch.courierScans = scans;
  const isNews = text && text.toUpperCase() !== String(order.courierStatus || '').toUpperCase();
  if (text) patch.courierStatus = text;
  if (map.ndr) patch.ndr = true;
  else if (map.status === 'delivered' || map.status === 'returned' || map.status === 'rto_initiated') patch.ndr = false;
  // A new failed attempt needs a new answer.
  if (map.ndr && isNews && order.ndrAnswer) patch.ndrAnswer = null;

  const next = map.status && map.status !== order.status && COURIER_FROM[map.status].includes(order.status) ? map.status : null;
  if (next) {
    patch.status = next;
    patch.timeline = [...(order.timeline || []), { status: next, at: new Date().toISOString(), note: `Courier: ${text}${awb ? ` (${awb})` : ''}` }];
  }
  let out = await saveOrder(order.id, patch);

  // Couriers send several RTO scans for one parcel; count one strike per order.
  if (['rto_initiated', 'returned'].includes(next) && !out.rtoFlagged) await recordRtoEvent(out);
  if (next === 'returned' && !out.stockRestored) {
    for (const l of out.items || []) {
      if (findById('products', l.productId)?.trackStock) adjustStock(l.productId, Number(l.qty) || 0, 'Courier return', { ref: out.number });
    }
    out = await saveOrder(out.id, { stockRestored: true });
  }
  if (next) notifyCustomer(out, next);
  const alarm = map.ndr || map.problem || map.status === 'rto_initiated' || map.status === 'returned' || (order.status === 'cancelled' && map.status === 'shipped');
  if (isNews && alarm && getSettings().email) {
    enqueueJob('mail', {
      to: getSettings().email,
      subject: `[Courier alert] ${text} on ${out.number}`,
      text: `Order ${out.number} (${out.address?.name}, ${out.address?.phone}) reported "${text}"${out.trackingId ? ` (AWB ${out.trackingId})` : ''}.${order.status === 'cancelled' ? ' This order is cancelled in the store.' : ''}`,
    });
  }
  return { order: out, changedTo: next };
}

/** Creates the order at Shiprocket once, even if two triggers fire together. */
export async function createShipmentFor(orderId, { parcel: override, pickupLocation, interactive = false } = {}) {
  const lockName = `shipment:${orderId}`;
  const token = await acquireLock(lockName, 90000);
  if (!token) throw fail('This shipment is already being created. Refresh in a moment.', 409);
  try {
    const order = findById('orders', orderId);
    if (!order) throw fail('Order not found', 404);
    if (order.shiprocketOrderId) return order;
    if (['cancelled', 'delivered', 'returned'].includes(order.status)) throw fail(`This order is ${order.status}, so it cannot be shipped.`);
    const parcel = parcelFor(order, override);
    const res = await createShiprocketShipment(order, { parcel, pickupLocation, interactive });
    if (res.skipped) throw fail(res.reason, 501);
    const awb = res.awb_code ? String(res.awb_code) : '';
    const out = await saveOrder(orderId, {
      shiprocketOrderId: res.order_id,
      shiprocketShipmentId: res.shipment_id,
      shipmentCreatedAt: new Date().toISOString(),
      shipPackage: { weight: parcel.weight, length: parcel.length, breadth: parcel.breadth, height: parcel.height, estimated: parcel.estimated },
      ...(awb ? { trackingId: awb, courier: res.courier_name || order.courier || '', trackingUrl: trackingLink(awb) } : {}),
    });
    // The customer may have cancelled while Shiprocket was answering.
    if (out.status === 'cancelled') cancelShipmentLater(out);
    return out;
  } finally {
    await releaseLock(lockName, token);
  }
}

/** Cancels at Shiprocket and clears the shipment so a new one can be made. */
export async function cancelShipmentFor(orderId, { interactive = false } = {}) {
  const o = findById('orders', orderId);
  if (!o?.shiprocketOrderId) return o;
  if (['shipped', 'delivered', 'rto_initiated', 'returned'].includes(o.status)) throw fail('The parcel is already with the courier. Contact Shiprocket support to stop it.');
  await cancelShiprocketOrder(o.shiprocketOrderId, { interactive });
  return saveOrder(orderId, {
    shiprocketOrderId: null, shiprocketShipmentId: null, shipmentCreatedAt: null, pickup: null, courierStatus: '', courierEtd: '', courierScans: [], courierId: null, courierFreight: null, ndr: false, ndrAnswer: null, pickupLocation: null,
    trackingId: '', courier: '', trackingUrl: '',
    shiprocketAttempt: (Number(o.shiprocketAttempt) || 0) + 1,
  });
}

/** Call whenever an order is cancelled, so the courier does not come for it. */
export function cancelShipmentLater(order) {
  if (order?.shiprocketOrderId && shiprocketConfigured()) enqueueJob('shiprocket_cancel', { orderId: order.id });
}

/** Scans of a return pickup. The team still checks the goods, so the order itself is not changed here. */
export async function applyReturnUpdate(order, { status = '', awb = '', courier = '', etd = '' } = {}) {
  const ret = order.returnShipment;
  const next = { ...ret, status: String(status).trim() || ret.status, awb: ret.awb || awb, courier: ret.courier || courier, etd: String(etd || ret.etd || '').slice(0, 40), syncedAt: new Date().toISOString() };
  const arrived = /DELIVERED/i.test(next.status) && !/UNDELIVERED|NOT DELIVERED/i.test(next.status);
  if (arrived && !ret.arrivedAt) {
    next.arrivedAt = new Date().toISOString();
    if (getSettings().email) enqueueJob('mail', { to: getSettings().email, subject: `[Return arrived] ${order.number}`, text: `The returned parcel for order ${order.number} has arrived. Check the goods, then mark it received and refund in the admin panel.` });
  }
  return saveOrder(order.id, { returnShipment: next });
}

const OPEN = ['confirmed', 'designing', 'printing', 'shipped', 'rto_initiated'];
let polling = false;
/** Safety net for missed webhooks: refreshes the parcels that were checked longest ago. */
export async function syncActiveShipments(limit = 25) {
  if (polling || !shiprocketConfigured()) return 0;
  polling = true;
  let n = 0;
  try {
    const list = col('orders').filter((o) => o.shiprocketOrderId && o.trackingId && OPEN.includes(o.status))
      .sort((a, b) => String(a.courierSyncedAt || '').localeCompare(String(b.courierSyncedAt || ''))).slice(0, limit);
    // One call for up to 50 parcels; parcels it does not answer for are asked one by one.
    const together = {};
    for (let i = 0; i < list.length && list.length > 1; i += 50) {
      try { Object.assign(together, await trackAwbs(list.slice(i, i + 50).map((o) => o.trackingId))); } catch { break; }
    }
    for (const o of list) {
      try {
        const t = together[o.trackingId] || await trackAwb(o.trackingId);
        await applyCourierUpdate(findById('orders', o.id), { ...t, awb: o.trackingId });
        n += 1;
      } catch (err) {
        if (err.circuitOpen) break;
      }
    }
  } finally { polling = false; }
  return n;
}
