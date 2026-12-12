// Meta WhatsApp Cloud API client + resilient config helper (circuit breaker & exponential backoff)
import { runWithResilience } from '../lib/infra/redisClient.js';

export function cleanPhone(raw = '') {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

export function getMetaConfig(waRoot = {}) {
  const meta = waRoot?.meta || {};
  const version = meta.graphVersion || process.env.META_GRAPH_API_VERSION || process.env.META_API_VERSION || 'v20.0';
  const phoneId = meta.phoneId || process.env.META_PHONE_ID || process.env.WHATSAPP_PHONE_NUMBER_ID || '';
  const wabaId = meta.wabaId || process.env.META_WABA_ID || process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '';
  const accessToken = meta.accessToken || process.env.META_WHATSAPP_TOKEN || process.env.META_ACCESS_TOKEN || '';
  const verifyToken = meta.verifyToken || process.env.META_WEBHOOK_VERIFY_TOKEN || process.env.WEBHOOK_VERIFY_TOKEN || 'koncept_wa_verify_2026';
  const configured = Boolean(phoneId && accessToken);
  return {
    version,
    apiBase: `https://graph.facebook.com/${version}`,
    phoneId,
    wabaId,
    accessToken,
    verifyToken,
    configured,
  };
}

async function metaRequest(cfg, url, options = {}) {
  try {
    return await runWithResilience('meta_whatsapp', async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const res = await fetch(url, {
          ...options,
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${cfg.accessToken}`,
            ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
            ...(options.headers || {}),
          },
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const e = data?.error || {};
          const msg = e.error_data?.details ? `${e.message} (${e.error_data.details})` : e.user_msg || e.message || `Meta API HTTP ${res.status}`;
          if (res.status >= 500 || res.status === 429) throw new Error(msg);
          return { ok: false, status: res.status, error: msg, data };
        }
        return { ok: true, status: res.status, data };
      } finally {
        clearTimeout(timer);
      }
    }, { maxAttempts: 3, baseDelayMs: 400, failureThreshold: 5, resetMs: 60e3 });
  } catch (err) {
    return { ok: false, status: 0, error: err.message || 'Meta API request failed' };
  }
}

export async function testMetaConnection(waRoot = {}) {
  const cfg = getMetaConfig(waRoot);
  if (!cfg.configured) {
    return {
      ok: true,
      mode: 'sandbox',
      connected: false,
      message: 'Running in Local Sandbox mode. Enter Meta Phone ID and Permanent Token to send live WhatsApp messages.',
      verifyToken: cfg.verifyToken,
    };
  }
  const r = await metaRequest(
    cfg,
    `${cfg.apiBase}/${cfg.phoneId}?fields=id,verified_name,display_phone_number,quality_rating,code_verification_status`
  );
  if (!r.ok) {
    return { ok: false, mode: 'live', connected: false, error: r.error, verifyToken: cfg.verifyToken };
  }
  return {
    ok: true,
    mode: 'live',
    connected: true,
    phone: r.data,
    verifyToken: cfg.verifyToken,
  };
}

export async function sendTextMessage(waRoot, to, text) {
  const cfg = getMetaConfig(waRoot);
  const phone = cleanPhone(to);
  if (!phone || phone.length < 10) return { success: false, error: `Invalid recipient phone: ${to}` };
  if (!cfg.configured) {
    return {
      success: true,
      simulated: true,
      messageId: `wamid.sandbox.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`,
    };
  }
  const r = await metaRequest(cfg, `${cfg.apiBase}/${cfg.phoneId}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: phone,
      type: 'text',
      text: { body: String(text || '').slice(0, 4096) },
    }),
  });
  if (!r.ok) return { success: false, error: r.error };
  return { success: true, simulated: false, messageId: r.data?.messages?.[0]?.id || null, data: r.data };
}

export async function sendMediaMessage(waRoot, to, { type = 'image', link, caption = '', filename = '' }) {
  const cfg = getMetaConfig(waRoot);
  const phone = cleanPhone(to);
  if (!phone || phone.length < 10) return { success: false, error: `Invalid recipient phone: ${to}` };
  if (!cfg.configured) {
    return {
      success: true,
      simulated: true,
      messageId: `wamid.sandbox.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`,
    };
  }
  const mediaType = ['image', 'video', 'document', 'audio'].includes(type) ? type : 'image';
  const obj = { link };
  if (caption && mediaType !== 'audio') obj.caption = caption;
  if (filename && mediaType === 'document') obj.filename = filename;

  const r = await metaRequest(cfg, `${cfg.apiBase}/${cfg.phoneId}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: phone,
      type: mediaType,
      [mediaType]: obj,
    }),
  });
  if (!r.ok) return { success: false, error: r.error };
  return { success: true, simulated: false, messageId: r.data?.messages?.[0]?.id || null, data: r.data };
}

export async function sendTemplateMessage(waRoot, to, { templateName, languageCode = 'en_US', components = [] }) {
  const cfg = getMetaConfig(waRoot);
  const phone = cleanPhone(to);
  if (!phone || phone.length < 10) return { success: false, error: `Invalid recipient phone: ${to}` };
  if (!cfg.configured) {
    return {
      success: true,
      simulated: true,
      messageId: `wamid.sandbox.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`,
    };
  }
  const template = { name: templateName, language: { code: languageCode } };
  if (components?.length) template.components = components;
  const r = await metaRequest(cfg, `${cfg.apiBase}/${cfg.phoneId}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: phone,
      type: 'template',
      template,
    }),
  });
  if (!r.ok) return { success: false, error: r.error };
  return { success: true, simulated: false, messageId: r.data?.messages?.[0]?.id || null, data: r.data };
}

export async function sendInteractiveButtonsMessage(waRoot, to, { bodyText, footerText = '', buttons = [] }) {
  const cfg = getMetaConfig(waRoot);
  const phone = cleanPhone(to);
  if (!phone || phone.length < 10) return { success: false, error: `Invalid recipient phone: ${to}` };
  if (!cfg.configured) {
    return {
      success: true,
      simulated: true,
      messageId: `wamid.sandbox.int.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`,
    };
  }
  const r = await metaRequest(cfg, `${cfg.apiBase}/${cfg.phoneId}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: phone,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: String(bodyText || '').slice(0, 1024) },
        ...(footerText ? { footer: { text: String(footerText).slice(0, 60) } } : {}),
        action: {
          buttons: buttons.slice(0, 3).map((b) => ({
            type: 'reply',
            reply: { id: String(b.id).slice(0, 256), title: String(b.title).slice(0, 20) },
          })),
        },
      },
    }),
  });
  if (!r.ok) return { success: false, error: r.error };
  return { success: true, simulated: false, messageId: r.data?.messages?.[0]?.id || null, data: r.data };
}

export async function fetchMetaTemplates(waRoot) {
  const cfg = getMetaConfig(waRoot);
  if (!cfg.configured || !cfg.wabaId) {
    return { ok: false, error: 'Meta WABA ID and Access Token are required to sync templates from Meta.' };
  }
  const r = await metaRequest(cfg, `${cfg.apiBase}/${cfg.wabaId}/message_templates?limit=100`);
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, templates: r.data?.data || [] };
}

export async function submitMetaTemplate(waRoot, payload) {
  const cfg = getMetaConfig(waRoot);
  if (!cfg.configured || !cfg.wabaId) {
    return { ok: true, simulated: true, id: `local-tpl-${Date.now()}`, status: 'APPROVED' };
  }
  const r = await metaRequest(cfg, `${cfg.apiBase}/${cfg.wabaId}/message_templates`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, simulated: false, id: r.data?.id, status: r.data?.status || 'PENDING' };
}
