import crypto from 'crypto';
import { getSettings } from './db.js';
import { runWithResilience } from './infra/redisClient.js';

export function normalizePhoneForMeta(raw = '') {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `91${digits}`;
  if (digits.startsWith('0') && digits.length === 11) return `91${digits.slice(1)}`;
  return digits;
}

export function sha256Norm(val = '') {
  const clean = String(val || '').trim().toLowerCase();
  if (!clean) return undefined;
  return crypto.createHash('sha256').update(clean).digest('hex');
}

export function buildMetaUserData({ email = '', phone = '', name = '', clientIp = '', userAgent = '' } = {}) {
  const cleanPhone = normalizePhoneForMeta(phone);
  const parts = String(name || '').trim().split(/\s+/);
  const fn = parts[0] || '';
  const ln = parts.slice(1).join(' ') || '';

  return {
    ...(email ? { em: [sha256Norm(email)] } : {}),
    ...(cleanPhone ? { ph: [sha256Norm(cleanPhone)] } : {}),
    ...(fn ? { fn: [sha256Norm(fn)] } : {}),
    ...(ln ? { ln: [sha256Norm(ln)] } : {}),
    ...(clientIp ? { client_ip_address: clientIp } : {}),
    ...(userAgent ? { client_user_agent: userAgent } : {}),
  };
}

export async function sendMetaCapiEvent({ eventName = 'Purchase', eventId, order, clientIp = '', userAgent = '' }) {
  let st = {};
  try { st = getSettings() || {}; } catch {}
  const pixelId = st.metaPixelId || process.env.META_PIXEL_ID || '';
  const accessToken = st.metaCapiToken || process.env.META_CAPI_TOKEN || '';
  if (!pixelId || !accessToken) {
    return { skipped: true, reason: 'Meta Pixel ID or CAPI access token not configured.' };
  }

  const addr = order?.address || {};
  const payload = {
    data: [
      {
        event_name: eventName,
        event_time: Math.floor(Date.now() / 1000),
        event_id: eventId || `kp_purchase_${order?.id || Date.now()}`,
        action_source: 'website',
        event_source_url: `${process.env.STORE_URL || 'https://konceptprint-website-frontend.vercel.app'}/order/${order?.id || ''}`,
        user_data: buildMetaUserData({
          email: addr.email,
          phone: addr.phone,
          name: addr.name,
          clientIp,
          userAgent,
        }),
        custom_data: {
          currency: 'INR',
          value: Number(order?.total) || 0,
          order_id: order?.number || order?.id,
          num_items: (order?.items || []).reduce((a, l) => a + (Number(l.qty) || 1), 0),
          content_ids: (order?.items || []).map((i) => i.productId),
          content_type: 'product',
        },
      },
    ],
  };

  return runWithResilience('meta_capi', async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(accessToken)}`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error?.message || `Meta CAPI HTTP ${res.status}`);
      return { ok: true, data };
    } finally {
      clearTimeout(timer);
    }
  }, { maxAttempts: 3, baseDelayMs: 500, failureThreshold: 5, resetMs: 60e3 });
}
