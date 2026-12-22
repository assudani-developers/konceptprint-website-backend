import { findById, getSettings } from './db.js';
import { cacheGet, cacheSet, cacheDelPrefix, runWithResilience } from './infra/redisClient.js';

// SHIPROCKET_API_BASE lets tests point at a mock server.
const SR_BASE = (process.env.SHIPROCKET_API_BASE || 'https://apiv2.shiprocket.in/v1/external').replace(/\/$/, '');
const TOKEN_KEY = 'shiprocket:jwt';
const TOKEN_TTL_SEC = 9 * 86400; // Shiprocket tokens last 240h (10 days); refresh at 9 days.

function srCreds() {
  let st = {};
  try { st = getSettings() || {}; } catch {}
  return {
    email: st.shiprocketEmail || process.env.SHIPROCKET_EMAIL || '',
    password: st.shiprocketPassword || process.env.SHIPROCKET_PASSWORD || '',
    pickupLocation: st.shiprocketPickup || process.env.SHIPROCKET_PICKUP || 'Primary',
    pickupPincode: st.shiprocketPickupPincode || process.env.SHIPROCKET_PICKUP_PINCODE || '342001',
    webhookSecret: st.shiprocketWebhookSecret || process.env.SHIPROCKET_WEBHOOK_SECRET || '',
  };
}

export function shiprocketConfigured() {
  const c = srCreds();
  return Boolean(c.email && c.password);
}

export const pickupPincode = () => srCreds().pickupPincode;

export function shiprocketWebhookSecret() {
  return srCreds().webhookSecret;
}

async function getShiprocketToken(forceRefresh = false) {
  if (!forceRefresh) {
    const cached = await cacheGet(TOKEN_KEY);
    if (cached) return cached;
  }
  const { email, password } = srCreds();
  if (!email || !password) {
    const err = new Error('Shiprocket credentials are not configured.');
    err.status = 501;
    throw err;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`${SR_BASE}/auth/login`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.token) {
      const e = new Error(data.message || `Shiprocket login failed (HTTP ${res.status}). Check the API user email and password.`);
      // A 4xx status stops the retry loop: repeating a wrong password locks the API user.
      e.status = res.ok ? 400 : res.status;
      throw e;
    }
    await cacheSet(TOKEN_KEY, data.token, TOKEN_TTL_SEC);
    return data.token;
  } finally {
    clearTimeout(timer);
  }
}

// Shiprocket reports field problems as { message, errors: { field: ['why'] } }.
function srErrorText(data, status) {
  const fields = data?.errors && typeof data.errors === 'object' ? Object.values(data.errors).flat().filter((x) => typeof x === 'string') : [];
  return [data?.message, ...fields].filter(Boolean).join(' ').slice(0, 400) || `Shiprocket HTTP ${status}`;
}

// `interactive` is for buttons in the admin panel: one longer attempt instead of slow background retries.
export async function srRequest(path, { method = 'GET', body, interactive = false } = {}) {
  return runWithResilience('shiprocket', async ({ signal }) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await getShiprocketToken(attempt === 1);
      const res = await fetch(`${SR_BASE}${path}`, {
        method,
        signal,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (res.status === 401 && attempt === 0) {
        await cacheDelPrefix('shiprocket:');
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const e = new Error(srErrorText(data, res.status));
        e.status = res.status;
        throw e;
      }
      return data;
    }
    throw new Error('Shiprocket authentication retry exhausted');
  }, interactive
    ? { maxAttempts: 1, failureThreshold: 10, resetMs: 60e3, timeoutMs: 25000 }
    : { maxAttempts: 3, baseDelayMs: 2000, failureThreshold: 10, resetMs: 120e3, timeoutMs: 15000 });
}

export async function checkPincodeServiceability({ pincode, weight = 0.5, cod = false }) {
  const cleanPin = String(pincode || '').replace(/\D/g, '').slice(0, 6);
  if (!/^\d{6}$/.test(cleanPin)) {
    return { serviceable: false, error: 'Enter a valid 6-digit pincode.' };
  }
  const kg = Math.min(100, Math.max(0.5, Number(weight) || 0.5));
  const cacheKey = `sr:pin:${cleanPin}:${cod ? 1 : 0}:${kg}`;
  const cached = await cacheGet(cacheKey);
  if (cached) return cached;

  const { pickupPincode } = srCreds();
  if (!shiprocketConfigured()) {
    const fb = { serviceable: true, live: false, codAvailable: true, courier: 'Express Courier', etdDays: '3–6', pincode: cleanPin };
    await cacheSet(cacheKey, fb, 1800);
    return fb;
  }

  try {
    const qs = new URLSearchParams({
      pickup_postcode: pickupPincode,
      delivery_postcode: cleanPin,
      weight: String(kg),
      cod: cod ? '1' : '0',
    });
    const data = await srRequest(`/courier/serviceability/?${qs}`);
    const couriers = data?.data?.available_courier_companies || [];
    const serviceable = couriers.length > 0;
    const best = couriers.sort((a, b) => (Number(a.rate) || 9999) - (Number(b.rate) || 9999))[0] || null;
    const out = {
      serviceable,
      live: true,
      pincode: cleanPin,
      codAvailable: serviceable && (!cod || couriers.some((c) => c.cod === 1 || c.cod === true)),
      courier: best?.courier_name || '',
      etd: best?.etd || '',
      rate: best ? Number(best.rate) || 0 : 0,
    };
    await cacheSet(cacheKey, out, 3600);
    return out;
  } catch (err) {
    return { serviceable: true, live: false, pincode: cleanPin, codAvailable: true, warning: err.message };
  }
}

/** Drop the saved login token and pincode answers (after the credentials or pickup address change). */
export async function resetShiprocketSession() {
  await cacheDelPrefix('shiprocket:').catch(() => {});
  await cacheDelPrefix('sr:pin:').catch(() => {});
}

export const trackingLink = (awb) => (awb ? `https://shiprocket.co/tracking/${encodeURIComponent(awb)}` : '');

const IST_MS = 5.5 * 36e5;
const round2 = (n) => Math.round(n * 100) / 100;

/** Packed pieces laid on top of each other: the widest base, and the heights added up (cm). */
export function stackSize(items) {
  const box = { length: 0, breadth: 0, height: 0, all: items.length > 0 };
  for (const { qty, p } of items) {
    const [long, wide, high] = [Number(p?.length) || 0, Number(p?.width) || 0, Number(p?.height) || 0];
    if (!(long && wide && high)) { box.all = false; continue; }
    box.length = Math.max(box.length, long, wide);
    box.breadth = Math.max(box.breadth, Math.min(long, wide));
    box.height += high * Math.max(1, Number(qty) || 1);
  }
  return box;
}

/**
 * Parcel weight and size for an order. Product weights are stored in grams per unit; when a product
 * has none the store default is used and `estimated` is true so the admin can correct it.
 */
export function parcelFor(order, override = {}) {
  let st = {};
  try { st = getSettings() || {}; } catch {}
  let grams = 0;
  let missing = 0;
  const sized = [];
  for (const l of order.items || []) {
    let w = 0;
    let p = null;
    try { p = findById('products', l.productId); w = Number(p?.weight) || 0; } catch {}
    sized.push({ qty: l.qty, p });
    if (w > 0) grams += w * Math.max(1, Number(l.qty) || 1);
    else missing += 1;
  }
  const fallback = Number(st.shiprocketDefaultWeight) || 0.5;
  const calculated = Math.max(missing ? fallback : 0.05, grams / 1000 + (grams && missing ? fallback : 0));
  const saved = order.shipPackage || {};
  const pick = (k, def) => { const v = Number(override[k] ?? saved[k]); return v > 0 ? v : def; };
  const box = stackSize(sized);
  // When only some items have a size, the parcel is never smaller than the store's usual box.
  const side = (k, usual) => (box.all && box[k] ? Math.min(300, Math.max(1, Math.ceil(box[k]))) : Math.min(300, Math.max(usual, Math.ceil(box[k]))));
  return {
    weight: round2(pick('weight', calculated)),
    length: pick('length', side('length', Number(st.shiprocketDefaultLength) || 25)),
    breadth: pick('breadth', side('breadth', Number(st.shiprocketDefaultBreadth) || 20)),
    height: pick('height', side('height', Number(st.shiprocketDefaultHeight) || 8)),
    estimated: missing > 0 && !(Number(override.weight ?? saved.weight) > 0),
  };
}

export const isCodShipment = (o) => o.paymentMethod === 'cod' && o.paymentStatus !== 'paid' && (o.amountDue === undefined || Number(o.amountDue) > 0);

/** The body of Shiprocket's "create custom order" call. */
export function shipmentPayload(order, { parcel, pickupLocation } = {}) {
  const pack = parcel || parcelFor(order);
  const addr = order.address || {};
  const parts = String(addr.name || 'Customer').trim().split(/\s+/);
  const isCod = isCodShipment(order);
  // A cancelled shipment keeps its order_id at Shiprocket, so a re-created one needs a new id.
  const attempt = Number(order.shiprocketAttempt) || 0;
  return {
    order_id: attempt ? `${order.number}-R${attempt}` : order.number,
    order_date: new Date(new Date(order.createdAt || Date.now()).getTime() + IST_MS).toISOString().slice(0, 16).replace('T', ' '),
    pickup_location: pickupLocation || srCreds().pickupLocation,
    billing_customer_name: parts[0] || 'Customer',
    billing_last_name: parts.slice(1).join(' ') || '.',
    billing_address: addr.line1 || '',
    billing_address_2: addr.line2 || '',
    billing_city: addr.city || '',
    billing_pincode: addr.pincode || '',
    billing_state: addr.state || '',
    billing_country: 'India',
    billing_email: addr.email || getSettings()?.email || '',
    billing_phone: String(addr.phone || '').replace(/\D/g, '').slice(-10),
    shipping_is_billing: true,
    order_items: (order.items || []).map((i, idx) => ({
      name: String(i.name || 'Print Item').slice(0, 120),
      sku: `${String(i.sku || i.productId || 'SKU').slice(0, 44)}-${idx + 1}`,
      units: Math.max(1, Math.floor(Number(i.qty) || 1)),
      selling_price: Math.max(0.01, Number(i.unit) || 0.01),
      hsn: String(i.hsn || '4911').replace(/\D/g, '') || '4911',
    })),
    payment_method: isCod ? 'COD' : 'Prepaid',
    // For COD this is what the courier collects, so an advance already paid online must come off.
    sub_total: Math.max(1, Number(isCod ? order.amountDue ?? order.total : order.total) || 1),
    length: pack.length,
    breadth: pack.breadth,
    height: pack.height,
    weight: pack.weight,
  };
}

export async function createShiprocketShipment(order, { parcel, pickupLocation, interactive = false } = {}) {
  if (!shiprocketConfigured()) {
    return { skipped: true, reason: 'Shiprocket credentials not configured.' };
  }
  const data = await srRequest('/orders/create/adhoc', { method: 'POST', body: shipmentPayload(order, { parcel, pickupLocation }), interactive });
  // Problems such as a wrong pickup name can come back as HTTP 200 without an order id.
  if (!data.order_id || !data.shipment_id) {
    const e = new Error(srErrorText(data, 200).replace('Shiprocket HTTP 200', 'Shiprocket did not create the shipment.'));
    e.status = 422;
    throw e;
  }
  return data;
}

// ---------- Calls used by the admin shipping screens ----------
const ui = { interactive: true };
const post = (path, body) => srRequest(path, { method: 'POST', body, ...ui });

export async function listPickupLocations() {
  const d = await srRequest('/settings/company/pickup', ui);
  return (d?.data?.shipping_address || []).map((a) => ({
    name: a.pickup_location, city: a.city || '', state: a.state || '', pincode: String(a.pin_code || ''), address: a.address || '', phone: String(a.phone || ''),
  }));
}

export async function walletBalance() {
  const d = await srRequest('/account/details/wallet-balance', ui);
  const n = Number(d?.data?.balance_amount);
  return Number.isFinite(n) ? n : null;
}

export async function couriersForOrder(order, parcel) {
  const qs = new URLSearchParams({
    pickup_postcode: srCreds().pickupPincode,
    delivery_postcode: String(order.address?.pincode || ''),
    weight: String(parcel.weight),
    length: String(parcel.length),
    breadth: String(parcel.breadth),
    height: String(parcel.height),
    cod: isCodShipment(order) ? '1' : '0',
    declared_value: String(Math.round(Number(order.total) || 0)),
  });
  const d = await srRequest(`/courier/serviceability/?${qs}`, ui);
  const recommended = Number(d?.data?.recommended_courier_company_id) || 0;
  return (d?.data?.available_courier_companies || []).map((c) => ({
    id: Number(c.courier_company_id),
    name: c.courier_name || '',
    rate: Number(c.rate) || 0,
    etd: c.etd || '',
    days: c.estimated_delivery_days || '',
    rating: Number(c.rating) || 0,
    cod: c.cod === 1 || c.cod === true,
    recommended: Number(c.courier_company_id) === recommended,
  })).sort((a, b) => a.rate - b.rate);
}

export async function assignAwb(shipmentId, courierId) {
  const d = await post('/courier/assign/awb', { shipment_id: shipmentId, ...(courierId ? { courier_id: courierId } : {}) });
  const x = d?.response?.data || {};
  if (!x.awb_code) {
    const e = new Error(x.awb_assign_error || d?.message || 'The courier did not give a tracking number. Try another courier.');
    e.status = 422;
    throw e;
  }
  return { awb: String(x.awb_code), courier: x.courier_name || '', courierId: Number(x.courier_company_id) || Number(courierId) || null, freight: Number(x.freight_charges) || null };
}

export async function schedulePickup(shipmentId) {
  const d = await post('/courier/generate/pickup', { shipment_id: [shipmentId] });
  const x = d?.response || {};
  if (Number(d?.pickup_status) !== 1) {
    const e = new Error((typeof x === 'string' && x) || x.data || d?.message || 'Pickup could not be scheduled.');
    e.status = 422;
    throw e;
  }
  return { date: x.pickup_scheduled_date || '', token: x.pickup_token_number || '' };
}

const DOCUMENTS = {
  label: { path: '/courier/generate/label', body: (o) => ({ shipment_id: [o.shiprocketShipmentId] }), key: 'label_url' },
  manifest: { path: '/manifests/generate', body: (o) => ({ shipment_id: [o.shiprocketShipmentId] }), key: 'manifest_url' },
  manifestAgain: { path: '/manifests/print', body: (o) => ({ order_ids: [o.shiprocketOrderId] }), key: 'manifest_url' },
  invoice: { path: '/orders/print/invoice', body: (o) => ({ ids: [String(o.shiprocketOrderId)] }), key: 'invoice_url' },
};
async function fetchDocument(order, kind) {
  const doc = DOCUMENTS[kind];
  const d = await post(doc.path, doc.body(order));
  if (!/^https:\/\//.test(d?.[doc.key] || '')) {
    const e = new Error(d?.message || d?.response || `Shiprocket did not return the ${kind}.`);
    e.status = 422;
    throw e;
  }
  return d[doc.key];
}
export async function shipmentDocument(order, kind) {
  if (kind !== 'manifest') return fetchDocument(order, kind);
  // A manifest is generated once; after that only the print call returns it.
  try { return await fetchDocument(order, 'manifest'); } catch (err) {
    try { return await fetchDocument(order, 'manifestAgain'); } catch { throw err; }
  }
}

export async function trackAwb(awb, { interactive = false } = {}) {
  return readTracking(await srRequest(`/courier/track/awb/${encodeURIComponent(awb)}`, { interactive }));
}

function readTracking(d) {
  const t = d?.tracking_data || {};
  const head = t.shipment_track?.[0] || {};
  return {
    status: String(head.current_status || ''),
    courier: head.courier_name || '',
    etd: t.etd || head.edd || '',
    scans: (t.shipment_track_activities || []).slice(0, 30).map((a) => ({ at: a.date || '', activity: a.activity || a['sr-status-label'] || '', location: a.location || '' })),
    error: t.error || '',
  };
}

/** Tracks up to 50 parcels in one call. Returns { awb: tracking }. */
export async function trackAwbs(awbs) {
  const d = await srRequest('/courier/track/awbs', { method: 'POST', body: { awbs } });
  const out = {};
  for (const entry of Array.isArray(d) ? d : [d]) for (const [awb, v] of Object.entries(entry || {})) if (v?.tracking_data) out[awb] = readTracking(v);
  return out;
}

export const cancelShiprocketOrder = (shiprocketOrderId, { interactive = false } = {}) =>
  srRequest('/orders/cancel', { method: 'POST', body: { ids: [shiprocketOrderId] }, interactive });
