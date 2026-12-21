// The rest of Shiprocket's API used by the admin panel: failed deliveries, return pickups, addresses,
// bulk paperwork and account statements. The core flow (create, courier, pickup, tracking) is in shiprocket.js.
import { getSettings } from './db.js';
import { listPickupLocations, pickupPincode, srRequest } from './shiprocket.js';

const ui = { interactive: true };
const get = (path) => srRequest(path, ui);
const send = (path, body, method = 'POST') => srRequest(path, { method, body, ...ui });
const fail = (message, status = 422) => Object.assign(new Error(message), { status });
const num = (v) => { const n = Number(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };
const text = (v, n = 200) => String(v ?? '').trim().slice(0, n);
const today = () => new Date(Date.now() + 5.5 * 36e5).toISOString().slice(0, 10);
export const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(new Date(v).getTime());
const inFuture = (v, maxDays) => isDay(v) && v > today() && new Date(v) - new Date(today()) <= maxDays * 864e5;

// ---------- Failed deliveries (NDR) ----------
export async function listNdr(page = 1) {
  const d = await get(`/ndr/all?page=${page}&per_page=50`);
  return (d?.data || []).map((x) => {
    const last = Array.isArray(x.history) ? x.history[0] || {} : {};
    return {
      awb: text(x.awb_code || last.awb), orderNumber: text(x.channel_order_id), name: text(x.customer_name), phone: text(x.customer_phone), courier: text(x.courier),
      reason: text(x.reason || last.ndr_reason), attempts: num(x.attempts), raisedAt: text(x.ndr_raised_at), status: text(x.status),
    };
  });
}
/** action: re-attempt or return. The new address and date are optional. */
export async function answerNdr(awb, { action, comments, phone, address1, address2, date }) {
  if (!['re-attempt', 'return'].includes(action)) throw fail('Choose deliver again or send back.', 400);
  const body = { action, comments: text(comments, 200) || (action === 'return' ? 'Please return to seller' : 'Customer is available, please deliver again') };
  if (action === 're-attempt') {
    if (phone) {
      const p = String(phone).replace(/\D/g, '').slice(-10);
      if (!/^[6-9]\d{9}$/.test(p)) throw fail('Enter a valid 10-digit phone number.', 400);
      body.phone = p;
    }
    if (address1) body.address1 = text(address1, 190);
    if (address2) body.address2 = text(address2, 190);
    if (date) {
      if (!inFuture(date, 7)) throw fail('Choose a delivery date within the next 7 days.', 400);
      body.deferred_date = date;
    }
  }
  return send(`/ndr/${encodeURIComponent(awb)}/action`, body);
}

// ---------- Address and pickup point ----------
export async function updateDeliveryAddress(order) {
  const a = order.address || {};
  return send('/orders/address/update', {
    order_id: order.shiprocketOrderId, shipping_customer_name: a.name, shipping_phone: String(a.phone || '').replace(/\D/g, '').slice(-10), shipping_address: a.line1,
    shipping_address_2: a.line2 || '', shipping_city: a.city, shipping_state: a.state, shipping_country: 'India', shipping_pincode: a.pincode, shipping_email: a.email || '',
  });
}
export const changePickup = (shiprocketOrderId, name) => send('/orders/address/pickup', { order_id: [shiprocketOrderId], pickup_location: name }, 'PATCH');

export async function addPickupLocation(b = {}) {
  const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const body = {
    pickup_location: text(b.name, 36), name: text(b.contact, 60), email: text(b.email, 120), phone, address: text(b.address, 80), address_2: text(b.address2, 80),
    city: text(b.city, 60), state: text(b.state, 60), country: 'India', pin_code: String(b.pincode || '').replace(/\D/g, ''),
  };
  for (const [k, label] of [['pickup_location', 'a short name'], ['name', 'the contact person'], ['city', 'the city'], ['state', 'the state']]) if (!body[k]) throw fail(`Enter ${label}.`, 400);
  if (body.address.length < 10) throw fail('Enter the full address with a house or shop number.', 400);
  if (!/^[6-9]\d{9}$/.test(phone)) throw fail('Enter a valid 10-digit phone number.', 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) throw fail('Enter a valid email.', 400);
  if (!/^[1-9]\d{5}$/.test(body.pin_code)) throw fail('Enter a valid 6-digit pincode.', 400);
  await send('/settings/company/addpickup', body);
  return listPickupLocations();
}

// ---------- Courier change and pickup date ----------
export async function reassignCourier(shipmentId, courierId) {
  const d = await send('/courier/assign/awb', { shipment_id: shipmentId, courier_id: courierId, status: 'reassign' });
  const x = d?.response?.data || {};
  if (!x.awb_code) throw fail(x.awb_assign_error || d?.message || 'The courier could not be changed. Shiprocket allows this once in 24 hours.');
  return { awb: String(x.awb_code), courier: x.courier_name || '', courierId: num(x.courier_company_id) || courierId, freight: num(x.freight_charges) || null };
}
export async function reschedulePickup(shipmentId, date) {
  if (date !== today() && !inFuture(date, 7)) throw fail('Choose a pickup date within the next 7 days.', 400);
  const d = await send('/courier/generate/pickup', { shipment_id: [shipmentId], status: 'retry', pickup_date: [date] });
  if (Number(d?.pickup_status) !== 1) throw fail((typeof d?.response === 'string' && d.response) || d?.response?.data || d?.message || 'The pickup could not be moved.');
  return { date: d.response?.pickup_scheduled_date || date, token: d.response?.pickup_token_number || '' };
}

// ---------- Return pickup from the customer ----------
export async function returnCouriers(order, parcel) {
  const qs = new URLSearchParams({ pickup_postcode: String(order.address?.pincode || ''), delivery_postcode: pickupPincode(), weight: String(parcel.weight), cod: '0', is_return: '1' });
  return couriers(await get(`/courier/serviceability/?${qs}`));
}
export async function createReturn(order, items, { parcel, warehouse, reason, attempt }) {
  const a = order.address || {};
  const st = getSettings();
  const [first, ...rest] = String(a.name || 'Customer').trim().split(/\s+/);
  const lines = items.map(({ item, qty }, i) => ({ name: text(item.name, 120), sku: `${text(item.sku || item.productId || 'SKU', 44)}-${i + 1}`, units: qty, selling_price: Math.max(0.01, num(item.unit)), hsn: String(item.hsn || '4911').replace(/\D/g, '') || '4911', return_reason: text(reason, 120) }));
  const d = await send('/orders/create/return', {
    order_id: `${order.number}-RET${attempt > 1 ? attempt : ''}`, order_date: today(),
    pickup_customer_name: first, pickup_last_name: rest.join(' '), pickup_address: a.line1, pickup_address_2: a.line2 || '', pickup_city: a.city, pickup_state: a.state, pickup_country: 'India', pickup_pincode: a.pincode,
    pickup_email: a.email || st.email || '', pickup_phone: String(a.phone || '').replace(/\D/g, '').slice(-10),
    shipping_customer_name: st.storeName || 'Store', shipping_address: warehouse.address, shipping_city: warehouse.city, shipping_state: warehouse.state, shipping_country: 'India', shipping_pincode: warehouse.pincode,
    shipping_email: st.email || '', shipping_phone: String(warehouse.phone || st.phone || '').replace(/\D/g, '').slice(-10),
    order_items: lines, payment_method: 'Prepaid', total_discount: 0, sub_total: Math.round(lines.reduce((s, l) => s + l.units * l.selling_price, 0) * 100) / 100,
    length: parcel.length, breadth: parcel.breadth, height: parcel.height, weight: parcel.weight,
  });
  if (!d?.order_id || !d?.shipment_id) throw fail(d?.message || 'Shiprocket did not create the return.');
  return { orderId: d.order_id, shipmentId: d.shipment_id };
}
export async function assignReturnAwb(shipmentId, courierId) {
  const d = await send('/courier/assign/awb', { shipment_id: shipmentId, ...(courierId ? { courier_id: courierId } : {}), is_return: 1 });
  const x = d?.response?.data || {};
  if (!x.awb_code) throw fail(x.awb_assign_error || d?.message || 'No courier accepted this return. Try another one.');
  return { awb: String(x.awb_code), courier: x.courier_name || '', freight: num(x.freight_charges) || null };
}

// ---------- Rates ----------
const couriers = (d) => (d?.data?.available_courier_companies || []).map((c) => ({
  id: num(c.courier_company_id), name: c.courier_name || '', rate: num(c.rate), etd: c.etd || '', days: c.estimated_delivery_days || '', rating: num(c.rating), cod: c.cod === 1 || c.cod === true, codCharges: num(c.cod_charges), rto: num(c.rto_charges),
})).sort((a, b) => a.rate - b.rate);
export async function rates({ from, to, weight, length, breadth, height, cod, value }) {
  const pin = /^[1-9]\d{5}$/;
  const origin = String(from || pickupPincode());
  if (!pin.test(origin) || !pin.test(String(to || ''))) throw fail('Enter two valid 6-digit pincodes.', 400);
  if (!(num(weight) > 0) || num(weight) > 200) throw fail('Enter a weight between 0 and 200 kg.', 400);
  const qs = new URLSearchParams({ pickup_postcode: origin, delivery_postcode: String(to), weight: String(num(weight)), cod: cod ? '1' : '0' });
  for (const [k, v] of Object.entries({ length, breadth, height, declared_value: value })) if (num(v) > 0) qs.set(k, String(num(v)));
  return couriers(await get(`/courier/serviceability/?${qs}`));
}

// ---------- Paperwork for many parcels ----------
const BULK = {
  label: { path: '/courier/generate/label', body: (l) => ({ shipment_id: l.map((o) => o.shiprocketShipmentId) }), key: 'label_url' },
  labelInvoice: { path: '/courier/generate/label-invoice', body: (l) => ({ shipment_ids: l.map((o) => o.shiprocketShipmentId) }), key: 'file_url' },
  invoice: { path: '/orders/print/invoice', body: (l) => ({ ids: l.map((o) => String(o.shiprocketOrderId)) }), key: 'invoice_url' },
  manifest: { path: '/manifests/generate', body: (l) => ({ shipment_id: l.map((o) => o.shiprocketShipmentId) }), key: 'manifest_url' },
  manifestAgain: { path: '/manifests/print', body: (l) => ({ order_ids: l.map((o) => o.shiprocketOrderId) }), key: 'manifest_url' },
};
export const BULK_KINDS = ['label', 'labelInvoice', 'invoice', 'manifest'];
async function bulkFile(list, kind) {
  const doc = BULK[kind];
  const d = await send(doc.path, doc.body(list));
  const url = d?.[doc.key] || d?.data?.[doc.key];
  if (!/^https:\/\//.test(url || '')) throw fail(d?.message || (typeof d?.response === 'string' && d.response) || 'Shiprocket did not return the file.');
  return url;
}
export async function bulkDocument(list, kind) {
  if (kind !== 'manifest') return bulkFile(list, kind);
  // A manifest is generated once; after that only the print call returns it.
  try { return await bulkFile(list, 'manifest'); } catch (err) { try { return await bulkFile(list, 'manifestAgain'); } catch { throw err; } }
}

// ---------- Account ----------
export async function statement({ page = 1, from, to } = {}) {
  const qs = new URLSearchParams({ page: String(page), per_page: '50' });
  if (isDay(from)) qs.set('from', from);
  if (isDay(to)) qs.set('to', to);
  const d = await get(`/account/details/statement?${qs}`);
  return (d?.data || []).filter((x) => x.created_at || num(x.debit_amount) || num(x.credit_amount)).map((x) => ({
    at: text(x.created_at), description: text(x.description || x.action), orderNumber: text(x.channel_order_id), awb: text(x.awb_code), debit: num(x.debit_amount), credit: num(x.credit_amount), balance: num(x.balance_amount), chargedWeight: text(x.charged_weight, 20),
  }));
}
export async function discrepancies() {
  const d = await get('/billing/discrepancy');
  return (Array.isArray(d?.data) ? d.data : []).map((x) => ({
    awb: text(x.awb_code || x.awb), orderNumber: text(x.channel_order_id || x.order_id), courier: text(x.courier_name || x.courier), entered: text(x.entered_weight, 20), charged: text(x.charged_weight, 20), amount: num(x.excess_amount ?? x.charge ?? x.amount), status: text(x.status, 60),
  }));
}
export async function activeCouriers() {
  const d = await get('/courier/courierListWithCounts?type=active');
  return (d?.courier_data || []).map((c) => ({ id: num(c.id), name: text(c.name), mode: num(c.mode) === 1 ? 'Air' : 'Surface', type: num(c.courier_type) === 1 ? 'Heavy' : '', pickup: text(c.realtime_tracking, 30) }));
}
