import { getSettings } from './db.js';
import { cacheGet, cacheSet, cacheDelPrefix, runWithResilience } from './infra/redisClient.js';

const SR_BASE = 'https://apiv2.shiprocket.in/v1/external';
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
      throw new Error(data.message || `Shiprocket auth failed (HTTP ${res.status})`);
    }
    await cacheSet(TOKEN_KEY, data.token, TOKEN_TTL_SEC);
    return data.token;
  } finally {
    clearTimeout(timer);
  }
}

async function srRequest(path, { method = 'GET', body } = {}) {
  return runWithResilience('shiprocket', async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await getShiprocketToken(attempt === 1);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const res = await fetch(`${SR_BASE}${path}`, {
          method,
          signal: controller.signal,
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
          const e = new Error(data.message || `Shiprocket HTTP ${res.status}`);
          e.status = res.status;
          throw e;
        }
        return data;
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error('Shiprocket authentication retry exhausted');
  }, { maxAttempts: 2, baseDelayMs: 500, failureThreshold: 5, resetMs: 60e3 });
}

export async function checkPincodeServiceability({ pincode, weight = 0.5, cod = false }) {
  const cleanPin = String(pincode || '').replace(/\D/g, '').slice(0, 6);
  if (!/^\d{6}$/.test(cleanPin)) {
    return { serviceable: false, error: 'Enter a valid 6-digit pincode.' };
  }
  const cacheKey = `sr:pin:${cleanPin}:${cod ? 1 : 0}`;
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
      weight: String(Math.max(0.5, Number(weight) || 0.5)),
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

export async function createShiprocketShipment(order) {
  if (!shiprocketConfigured()) {
    return { skipped: true, reason: 'Shiprocket credentials not configured.' };
  }
  const { pickupLocation } = srCreds();
  const addr = order.address || {};
  const parts = String(addr.name || 'Customer').trim().split(/\s+/);
  const firstName = parts[0] || 'Customer';
  const lastName = parts.slice(1).join(' ') || '.';
  const isCod = order.paymentMethod === 'cod' && order.paymentStatus !== 'paid';

  const payload = {
    order_id: order.number,
    order_date: (order.createdAt || new Date().toISOString()).slice(0, 16).replace('T', ' '),
    pickup_location: pickupLocation,
    billing_customer_name: firstName,
    billing_last_name: lastName,
    billing_address: addr.line1 || 'Address',
    billing_address_2: addr.line2 || '',
    billing_city: addr.city || 'Jodhpur',
    billing_pincode: addr.pincode || '342001',
    billing_state: addr.state || 'Rajasthan',
    billing_country: 'India',
    billing_email: addr.email || 'orders@konceptprint.in',
    billing_phone: String(addr.phone || '').replace(/\D/g, '').slice(-10),
    shipping_is_billing: true,
    order_items: (order.items || []).map((i, idx) => ({
      name: String(i.name || 'Print Item').slice(0, 120),
      sku: String(i.sku || i.productId || `SKU-${idx + 1}`).slice(0, 50),
      units: Math.max(1, Math.floor(Number(i.qty) || 1)),
      selling_price: Math.max(1, Number(i.unit) || 1),
      hsn: String(i.hsn || '4911'),
    })),
    payment_method: isCod ? 'COD' : 'Prepaid',
    sub_total: Math.max(1, Number(order.total) || 1),
    length: 25,
    breadth: 20,
    height: 8,
    weight: Math.max(0.5, (order.items || []).reduce((a, l) => a + (Number(l.qty) || 1) * 0.25, 0)),
  };

  return srRequest('/orders/create/adhoc', { method: 'POST', body: payload });
}
