import { Router } from 'express';
import { cancelShipmentLater } from '../lib/shipments.js';
import crypto from 'crypto';
import { col, findById, insert, update, remove, getRoot, patchRoot, getSettings, upsertRowDirect } from '../lib/db.js';
import { canTransitionOrderStatus } from '../lib/orderStateMachine.js';
import { enqueueJob } from '../lib/infra/redisClient.js';
import {
  cleanPhone,
  getMetaConfig,
  testMetaConnection,
  sendTextMessage,
  sendMediaMessage,
  sendTemplateMessage,
  fetchMetaTemplates,
  submitMetaTemplate,
} from '../services/metaWhatsapp.js';

const sseClients = new Set();
const STATUS_PRIORITY = { failed: 0, sent: 1, delivered: 2, read: 3 };
const str = (v, n = 400) => String(v ?? '').trim().slice(0, n);
const num = (v, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb);

function broadcast(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(frame); } catch { sseClients.delete(res); }
  }
}

function waConfig() {
  const cur = getRoot('whatsapp') || {};
  return {
    enabled: cur.enabled !== false,
    businessNumber: cur.businessNumber || '',
    welcomeReply: cur.welcomeReply || 'Hi! Thanks for messaging Koncept Print. Share your budget & qty and we will send a curated proposal board right away.',
    triggers: Array.isArray(cur.triggers) ? cur.triggers : [],
    meta: cur.meta || {},
  };
}

function ensureWaSeeded() {
  if (col('waTemplates').length === 0) {
    insert('waTemplates', {
      id: 'tpl-showcase',
      name: 'showcase_invite',
      category: 'MARKETING',
      language: 'en_US',
      status: 'APPROVED',
      headerType: 'NONE',
      body: 'Hi {{1}}, we curated a private corporate gifting & print showcase for {{2}}. Browse MOQs and approve your quote here: {{3}}',
      footer: 'Koncept Print Studio',
    });
    insert('waTemplates', {
      id: 'tpl-quote',
      name: 'quote_ready_alert',
      category: 'UTILITY',
      language: 'en_US',
      status: 'APPROVED',
      headerType: 'NONE',
      body: 'Hello {{1}}, your custom quote {{2}} is ready for review. Open your link to approve mockups or submit PO.',
      footer: 'Koncept Print B2B Desk',
    });
    insert('waTemplates', {
      id: 'tpl-dispatch',
      name: 'order_dispatch_update',
      category: 'UTILITY',
      language: 'en_US',
      status: 'APPROVED',
      headerType: 'NONE',
      body: 'Good news {{1}}! Order {{2}} has been dispatched via {{3}} (AWB: {{4}}).',
      footer: 'Koncept Print Logistics',
    });
  }
}

function windowStateFor(contact) {
  const last = contact?.lastInboundAt || null;
  const open = last ? (Date.now() - new Date(last).getTime()) < 24 * 3600e3 : false;
  return {
    open,
    lastInboundAt: last,
    expiresAt: last ? new Date(new Date(last).getTime() + 24 * 3600e3).toISOString() : null,
  };
}

function findOrCreateContact(phoneRaw, nameFallback = '') {
  const phone = cleanPhone(phoneRaw);
  let contact = col('waContacts').find((c) => cleanPhone(c.phone) === phone);
  if (!contact) {
    contact = insert('waContacts', {
      name: nameFallback || `+${phone}`,
      company: '',
      phone,
      email: '',
      tags: ['Inbound'],
      optedIn: true,
      lastInboundAt: null,
      lastMessageText: '',
      lastMessageAt: new Date().toISOString(),
      unreadCount: 0,
    });
  }
  return contact;
}

async function runAutoReply(contact, inboundText) {
  const cfg = waConfig();
  if (!cfg.enabled) return null;
  const txt = String(inboundText || '').toLowerCase();
  const triggers = (cfg.triggers || []).filter((t) => t.active !== false && t.keyword);
  const matched = triggers.find((t) => txt.includes(String(t.keyword).toLowerCase()));
  const replyBody = matched
    ? `${matched.reply}${matched.showcaseSlug ? `\nView showcase: /showcase/${matched.showcaseSlug}` : ''}`
    : (col('waMessages').filter((m) => m.contactId === contact.id && m.direction === 'inbound').length <= 1 ? cfg.welcomeReply : '');
  if (!replyBody) return null;

  const sent = await sendTextMessage(cfg, contact.phone, replyBody);
  if (!sent.success) return null;

  const msg = insert('waMessages', {
    contactId: contact.id,
    direction: 'outbound',
    type: 'text',
    body: replyBody,
    wamid: sent.messageId,
    status: 'sent',
    autoReply: true,
    timestamp: new Date().toISOString(),
  });
  update('waContacts', contact.id, { lastMessageText: replyBody, lastMessageAt: msg.timestamp });
  broadcast('message', { contactId: contact.id, message: msg });
  return msg;
}

// =========================================================================
// Public Meta Webhook Router (/api/webhook/whatsapp)
// =========================================================================
export function createWaWebhookRouter() {
  const w = Router();

  w.get('/', (req, res) => {
    ensureWaSeeded();
    const cfg = getMetaConfig(waConfig());
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token === cfg.verifyToken) {
      return res.status(200).send(challenge);
    }
    return res.status(403).json({ error: 'Webhook verification failed' });
  });

  w.post('/', async (req, res) => {
    ensureWaSeeded();
    const cfg = getMetaConfig(waConfig());
    const appSecret = waConfig().meta?.appSecret || process.env.META_APP_SECRET || '';
    if (appSecret) {
      const sig = String(req.headers['x-hub-signature-256'] || '');
      const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(JSON.stringify(req.body || {})).digest('hex');
      if (!sig || sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
        return res.status(401).json({ error: 'Invalid Meta webhook signature' });
      }
    }
    res.status(200).json({ status: 'received' });

    const body = req.body || {};
    insert('waWebhookLogs', { payload: body, receivedAt: new Date().toISOString() });
    const logs = col('waWebhookLogs');
    if (logs.length > 100) logs.length = 100;
    if (!body.entry || !Array.isArray(body.entry)) return;

    for (const entry of body.entry) {
      for (const change of entry.changes || []) {
        const value = change.value;
        if (!value) continue;

        if (Array.isArray(value.messages)) {
          for (const m of value.messages) {
            const profileName = value.contacts?.[0]?.profile?.name || '';
            const contact = findOrCreateContact(m.from, profileName);
            let msgText = '';
            let interactiveId = '';
            if (m.type === 'text') msgText = m.text?.body || '';
            else if (m.type === 'interactive') {
              interactiveId = m.interactive?.button_reply?.id || m.interactive?.list_reply?.id || '';
              msgText = m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '[Interactive reply]';
            } else msgText = `[${m.type || 'message'}]`;

            const ts = Number(m.timestamp) > 0
              ? new Date(Number(m.timestamp) >= 1e12 ? Number(m.timestamp) : Number(m.timestamp) * 1000).toISOString()
              : new Date().toISOString();

            const saved = insert('waMessages', {
              contactId: contact.id,
              direction: 'inbound',
              type: m.type || 'text',
              body: msgText,
              wamid: m.id,
              status: 'delivered',
              timestamp: ts,
            });
            const isOptOut = /^\s*(stop|unsubscribe|opt\s*out|cancel\s*promo)\s*$/i.test(msgText);
            update('waContacts', contact.id, {
              lastInboundAt: ts,
              lastMessageText: msgText,
              lastMessageAt: ts,
              unreadCount: (contact.unreadCount || 0) + 1,
              ...(isOptOut ? { optedIn: false, optedOutAt: ts } : {}),
            });
            broadcast('message', { contactId: contact.id, message: saved });

            if (isOptOut) {
              await sendTextMessage(waConfig(), contact.phone, 'You have been opted out from promotional WhatsApp messages. Reply START anytime to re-subscribe.');
              continue;
            }

            if (interactiveId.startsWith('COD_CONFIRM:') || interactiveId.startsWith('COD_CANCEL:')) {
              const orderNo = interactiveId.split(':')[1];
              const order = col('orders').find((o) => o.number === orderNo);
              if (order) {
                if (interactiveId.startsWith('COD_CONFIRM:') && canTransitionOrderStatus(order.status, 'confirmed')) {
                  const upd = update('orders', order.id, {
                    status: 'confirmed',
                    timeline: [...(order.timeline || []), { status: 'confirmed', at: ts, note: 'COD confirmed by customer on WhatsApp' }],
                  });
                  await upsertRowDirect('orders', upd).catch(() => {});
                  enqueueJob('shiprocket_create', { orderId: order.id });
                  await sendTextMessage(waConfig(), contact.phone, `Confirmed! Your COD order ${order.number} is now queued for production & dispatch.`);
                } else if (interactiveId.startsWith('COD_CANCEL:') && canTransitionOrderStatus(order.status, 'cancelled')) {
                  for (const l of order.items || []) {
                    const p = findById('products', l.productId);
                    if (p?.trackStock && !order.stockRestored) update('products', p.id, { stock: (Number(p.stock) || 0) + (Number(l.qty) || 0) });
                  }
                  const upd = update('orders', order.id, {
                    status: 'cancelled',
                    stockRestored: true,
                    timeline: [...(order.timeline || []), { status: 'cancelled', at: ts, note: 'COD cancelled by customer on WhatsApp' }],
                  });
                  cancelShipmentLater(upd);
                  await upsertRowDirect('orders', upd).catch(() => {});
                  await sendTextMessage(waConfig(), contact.phone, `Your COD order ${order.number} has been cancelled as requested.`);
                }
              }
              continue;
            }

            await runAutoReply(contact, msgText);
          }
        }

        if (Array.isArray(value.statuses)) {
          for (const st of value.statuses) {
            const msg = col('waMessages').find((x) => x.wamid === st.id);
            if (msg) {
              const curP = STATUS_PRIORITY[msg.status] ?? -1;
              const nextP = STATUS_PRIORITY[st.status] ?? -1;
              if (nextP >= curP) {
                update('waMessages', msg.id, { status: st.status });
                broadcast('status', { messageId: msg.id, wamid: st.id, status: st.status });
              }
            }
          }
        }
      }
    }
  });

  return w;
}

// =========================================================================
// Main WhatsApp Cloud API & CRM Router (/api/wa)
// =========================================================================
export function createWaRouter() {
  const r = Router();

  // Ensure WA collections exist on every hit cleanly
  r.use((_req, _res, next) => {
    ensureWaSeeded();
    next();
  });

  // Real-time SSE Stream for Live Chat & Status Updates
  r.get('/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { clearInterval(keepAlive); }
    }, 20000);
    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  // Analytics & Dashboard (matches Morihix dashboard contract)
  r.get('/dashboard', (_req, res) => {
    const contacts = col('waContacts');
    const lists = col('waLists');
    const campaigns = col('waCampaigns');
    const messages = col('waMessages');
    const outbound = messages.filter((m) => m.direction === 'outbound');
    const inbound = messages.filter((m) => m.direction === 'inbound');

    const statusCount = { sent: 0, delivered: 0, read: 0, failed: 0 };
    for (const m of outbound) {
      if (m.status in statusCount) statusCount[m.status] += 1;
      else statusCount.sent += 1;
    }
    const deliveredOrRead = statusCount.delivered + statusCount.read;
    const deliveryRate = outbound.length > 0 ? ((deliveredOrRead / outbound.length) * 100).toFixed(1) : '100.0';

    res.json({
      totalLeads: contacts.length,
      totalLists: lists.length,
      totalCampaigns: campaigns.length,
      totalTemplates: col('waTemplates').length,
      totalMessagesSent: outbound.length,
      totalMessagesReceived: inbound.length,
      deliveryRate,
      campaignStatus: statusCount,
      recentInbound: inbound.slice(0, 8).map((m) => {
        const c = findById('waContacts', m.contactId) || {};
        return { ...m, contactName: c.name || 'Unknown', phone: c.phone || '' };
      }),
    });
  });

  // Settings, Meta Credentials & Health Test
  r.get('/settings', (_req, res) => {
    const wa = waConfig();
    const meta = getMetaConfig(wa);
    const store = getSettings();
    res.json({
      enabled: wa.enabled,
      businessNumber: wa.businessNumber,
      welcomeReply: wa.welcomeReply,
      triggers: wa.triggers,
      meta: {
        graphVersion: meta.version,
        phoneId: meta.phoneId,
        wabaId: meta.wabaId,
        verifyToken: meta.verifyToken,
        hasToken: Boolean(meta.accessToken),
        tokenPreview: meta.accessToken ? `${meta.accessToken.slice(0, 6)}••••${meta.accessToken.slice(-4)}` : '',
        hasSecret: Boolean(wa.meta?.appSecret || process.env.META_APP_SECRET),
        configured: meta.configured,
      },
      storeName: store.storeName,
    });
  });

  r.put('/settings', (req, res) => {
    const cur = waConfig();
    const metaPatch = req.body.meta && typeof req.body.meta === 'object' ? req.body.meta : {};
    const nextMeta = { ...cur.meta };
    if (metaPatch.graphVersion != null) nextMeta.graphVersion = str(metaPatch.graphVersion, 20);
    if (metaPatch.phoneId != null) nextMeta.phoneId = str(metaPatch.phoneId, 80);
    if (metaPatch.wabaId != null) nextMeta.wabaId = str(metaPatch.wabaId, 80);
    if (metaPatch.verifyToken != null) nextMeta.verifyToken = str(metaPatch.verifyToken, 120);
    if (metaPatch.accessToken != null && !String(metaPatch.accessToken).includes('••••')) {
      nextMeta.accessToken = str(metaPatch.accessToken, 400);
    }
    if (metaPatch.appSecret != null && !String(metaPatch.appSecret).includes('••••')) {
      nextMeta.appSecret = str(metaPatch.appSecret, 200);
    }

    const updated = patchRoot('whatsapp', {
      ...(req.body.enabled != null ? { enabled: !!req.body.enabled } : {}),
      ...(req.body.businessNumber != null ? { businessNumber: str(req.body.businessNumber, 40) } : {}),
      ...(req.body.welcomeReply != null ? { welcomeReply: str(req.body.welcomeReply, 600) } : {}),
      ...(Array.isArray(req.body.triggers) ? { triggers: req.body.triggers.slice(0, 30) } : {}),
      meta: nextMeta,
    });
    res.json({ ok: true, whatsapp: updated });
  });

  r.post('/test-connection', async (_req, res) => {
    const result = await testMetaConnection(waConfig());
    res.json(result);
  });

  // Contacts & Bulk Import
  r.get('/contacts', (req, res) => {
    const q = str(req.query.q, 100).toLowerCase();
    let list = col('waContacts');
    if (q) {
      list = list.filter((c) => `${c.name} ${c.company} ${c.phone} ${c.email}`.toLowerCase().includes(q));
    }
    res.json(list);
  });

  r.post('/contacts', (req, res) => {
    const phone = cleanPhone(req.body.phone);
    const name = str(req.body.name, 120);
    if (!phone || phone.length < 10) return res.status(400).json({ error: 'Valid phone number is required' });
    const existing = col('waContacts').find((c) => cleanPhone(c.phone) === phone);
    if (existing) return res.json(update('waContacts', existing.id, { name: name || existing.name, company: str(req.body.company || existing.company, 120), email: str(req.body.email || existing.email, 120) }));
    const row = insert('waContacts', {
      name: name || `+${phone}`,
      company: str(req.body.company, 120),
      phone,
      email: str(req.body.email, 120),
      tags: Array.isArray(req.body.tags) ? req.body.tags : ['Lead'],
      optedIn: req.body.optedIn !== false,
      lastInboundAt: null,
      lastMessageText: '',
      lastMessageAt: new Date().toISOString(),
      unreadCount: 0,
    });
    res.json(row);
  });

  r.post('/contacts/import', (req, res) => {
    const rows = Array.isArray(req.body.contacts) ? req.body.contacts : [];
    if (!rows.length) return res.status(400).json({ error: 'Provide at least one contact row' });
    let added = 0;
    let updatedCount = 0;
    const listId = str(req.body.listId, 80);
    const ids = [];
    for (const item of rows.slice(0, 500)) {
      const phone = cleanPhone(item.phone || item.mobile || '');
      if (!phone || phone.length < 10) continue;
      const existing = col('waContacts').find((c) => cleanPhone(c.phone) === phone);
      if (existing) {
        update('waContacts', existing.id, {
          name: str(item.name, 120) || existing.name,
          company: str(item.company, 120) || existing.company,
        });
        ids.push(existing.id);
        updatedCount += 1;
      } else {
        const created = insert('waContacts', {
          name: str(item.name, 120) || `+${phone}`,
          company: str(item.company, 120),
          phone,
          email: str(item.email, 120),
          tags: Array.isArray(item.tags) ? item.tags : ['Imported'],
          optedIn: true,
          lastInboundAt: null,
          lastMessageText: '',
          lastMessageAt: new Date().toISOString(),
          unreadCount: 0,
        });
        ids.push(created.id);
        added += 1;
      }
    }
    if (listId) {
      const list = findById('waLists', listId);
      if (list) update('waLists', listId, { contactIds: [...new Set([...(list.contactIds || []), ...ids])] });
    }
    res.json({ ok: true, added, updated: updatedCount, totalProcessed: ids.length });
  });

  r.delete('/contacts/:id', (req, res) => res.json({ ok: remove('waContacts', req.params.id) }));

  // Audience Lists
  r.get('/lists', (_req, res) => {
    const contacts = col('waContacts');
    const lists = col('waLists').map((l) => ({
      ...l,
      count: (l.contactIds || []).filter((id) => contacts.some((c) => c.id === id)).length,
    }));
    res.json(lists);
  });

  r.post('/lists', (req, res) => {
    const name = str(req.body.name, 120);
    if (!name) return res.status(400).json({ error: 'List name is required' });
    const row = insert('waLists', {
      name,
      description: str(req.body.description, 240),
      contactIds: Array.isArray(req.body.contactIds) ? req.body.contactIds : [],
    });
    res.json({ ...row, count: row.contactIds.length });
  });

  r.delete('/lists/:id', (req, res) => res.json({ ok: remove('waLists', req.params.id) }));

  // Conversations & Two-Way Messaging
  r.get('/messages/conversations', (_req, res) => {
    const contacts = [...col('waContacts')].sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0));
    res.json(contacts.map((c) => ({ ...c, window: windowStateFor(c) })));
  });

  r.get('/messages/inbound', (_req, res) => {
    const inbound = col('waMessages').filter((m) => m.direction === 'inbound').slice(0, 50);
    res.json(inbound.map((m) => ({ ...m, contact: findById('waContacts', m.contactId) })));
  });

  r.get('/messages/:contactId', (req, res) => {
    const contact = findById('waContacts', req.params.contactId);
    if (!contact) return res.status(404).json({ error: 'Contact not found' });
    if (contact.unreadCount > 0) update('waContacts', contact.id, { unreadCount: 0 });
    const messages = col('waMessages')
      .filter((m) => m.contactId === contact.id)
      .sort((a, b) => new Date(a.timestamp || 0) - new Date(b.timestamp || 0));
    res.json({ contact, messages, window: windowStateFor(contact) });
  });

  r.post('/messages/send', async (req, res) => {
    const contact = findById('waContacts', req.body.contactId) || (req.body.phone ? findOrCreateContact(req.body.phone, req.body.name) : null);
    if (!contact) return res.status(404).json({ error: 'Contact not found' });

    const text = str(req.body.text, 4096);
    const mediaUrl = str(req.body.mediaUrl, 500);
    const mediaType = str(req.body.mediaType || 'image', 20);
    if (!text && !mediaUrl) return res.status(400).json({ error: 'Message text or media URL is required' });

    const wa = waConfig();
    const sent = mediaUrl
      ? await sendMediaMessage(wa, contact.phone, { type: mediaType, link: mediaUrl, caption: text })
      : await sendTextMessage(wa, contact.phone, text);

    if (!sent.success) return res.status(400).json({ error: sent.error });

    const msg = insert('waMessages', {
      contactId: contact.id,
      direction: 'outbound',
      type: mediaUrl ? mediaType : 'text',
      body: text || `[${mediaType}]`,
      mediaUrl: mediaUrl || null,
      wamid: sent.messageId,
      simulated: !!sent.simulated,
      status: sent.simulated ? 'delivered' : 'sent',
      timestamp: new Date().toISOString(),
    });
    update('waContacts', contact.id, { lastMessageText: msg.body, lastMessageAt: msg.timestamp });
    broadcast('message', { contactId: contact.id, message: msg });
    res.json({ ok: true, message: msg, simulated: !!sent.simulated });
  });

  r.post('/messages/send-template', async (req, res) => {
    const contact = findById('waContacts', req.body.contactId);
    if (!contact) return res.status(404).json({ error: 'Contact not found' });
    const tplName = str(req.body.templateName, 120);
    if (!tplName) return res.status(400).json({ error: 'Template name is required' });
    const tpl = col('waTemplates').find((t) => t.name === tplName);
    const params = Array.isArray(req.body.params) ? req.body.params : [];

    let rendered = tpl?.body || `Template: ${tplName}`;
    params.forEach((val, idx) => { rendered = rendered.replaceAll(`{{${idx + 1}}}`, String(val)); });

    const components = params.length
      ? [{ type: 'body', parameters: params.map((p) => ({ type: 'text', text: String(p) })) }]
      : [];

    const sent = await sendTemplateMessage(waConfig(), contact.phone, {
      templateName: tplName,
      languageCode: tpl?.language || 'en_US',
      components,
    });
    if (!sent.success) return res.status(400).json({ error: sent.error });

    const msg = insert('waMessages', {
      contactId: contact.id,
      direction: 'outbound',
      type: 'template',
      templateName: tplName,
      body: rendered,
      wamid: sent.messageId,
      simulated: !!sent.simulated,
      status: sent.simulated ? 'delivered' : 'sent',
      timestamp: new Date().toISOString(),
    });
    update('waContacts', contact.id, { lastMessageText: msg.body, lastMessageAt: msg.timestamp });
    broadcast('message', { contactId: contact.id, message: msg });
    res.json({ ok: true, message: msg });
  });

  // Simulates an inbound client WhatsApp message & triggers Auto-Reply Engine
  r.post('/messages/simulate-inbound', async (req, res) => {
    const rawPhone = str(req.body.phone, 24);
    const contact = findById('waContacts', req.body.contactId) || (rawPhone ? findOrCreateContact(rawPhone, str(req.body.name, 80)) : null);
    if (!contact) return res.status(400).json({ error: 'contactId or phone is required' });
    const text = str(req.body.text, 1000);
    if (!text) return res.status(400).json({ error: 'Inbound text is required' });
    const ts = new Date().toISOString();
    const inbound = insert('waMessages', {
      contactId: contact.id,
      direction: 'inbound',
      type: 'text',
      body: text,
      wamid: `wamid.sim.in.${Date.now()}`,
      status: 'delivered',
      timestamp: ts,
    });
    update('waContacts', contact.id, {
      lastInboundAt: ts,
      lastMessageText: text,
      lastMessageAt: ts,
      unreadCount: (contact.unreadCount || 0) + 1,
    });
    broadcast('message', { contactId: contact.id, message: inbound });
    const autoReply = await runAutoReply(contact, text);
    res.json({ ok: true, inbound, autoReply });
  });

  // Meta Message Templates
  r.get('/templates', (_req, res) => res.json(col('waTemplates')));

  r.post('/templates', async (req, res) => {
    const name = str(req.body.name, 100).toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const body = str(req.body.body, 1024);
    if (!name || !body) return res.status(400).json({ error: 'Template name and body are required' });

    const category = str(req.body.category || 'MARKETING', 30).toUpperCase();
    const language = str(req.body.language || 'en_US', 20);
    const submitRes = await submitMetaTemplate(waConfig(), {
      name,
      category,
      language,
      components: [{ type: 'BODY', text: body }],
    });
    if (!submitRes.ok) return res.status(400).json({ error: submitRes.error });

    const row = insert('waTemplates', {
      name,
      category,
      language,
      status: submitRes.status || 'APPROVED',
      headerType: str(req.body.headerType || 'NONE', 20),
      body,
      footer: str(req.body.footer, 60),
    });
    res.json(row);
  });

  r.post('/templates/sync', async (_req, res) => {
    const synced = await fetchMetaTemplates(waConfig());
    if (!synced.ok) return res.status(400).json({ error: synced.error });
    let count = 0;
    for (const mt of synced.templates) {
      const existing = col('waTemplates').find((t) => t.name === mt.name);
      const bodyComp = (mt.components || []).find((c) => c.type === 'BODY');
      if (existing) {
        update('waTemplates', existing.id, { status: mt.status, body: bodyComp?.text || existing.body });
      } else {
        insert('waTemplates', {
          name: mt.name,
          category: mt.category || 'MARKETING',
          language: mt.language || 'en_US',
          status: mt.status || 'APPROVED',
          body: bodyComp?.text || '',
        });
        count += 1;
      }
    }
    res.json({ ok: true, synced: synced.templates.length, added: count });
  });

  r.delete('/templates/:id', (req, res) => res.json({ ok: remove('waTemplates', req.params.id) }));

  // Broadcast Campaigns
  r.get('/campaigns', (_req, res) => res.json(col('waCampaigns')));

  r.post('/campaigns', async (req, res) => {
    const name = str(req.body.name, 140);
    const templateName = str(req.body.templateName, 120);
    const listId = str(req.body.listId, 80);
    if (!name || !templateName) return res.status(400).json({ error: 'Campaign name and template are required' });

    const list = listId ? findById('waLists', listId) : null;
    const targetContacts = list
      ? col('waContacts').filter((c) => (list.contactIds || []).includes(c.id) && c.optedIn !== false)
      : col('waContacts').filter((c) => c.optedIn !== false);

    const tpl = col('waTemplates').find((t) => t.name === templateName);
    const wa = waConfig();
    const vars = Array.isArray(req.body.variables) ? req.body.variables : [];

    let sentCount = 0;
    let deliveredCount = 0;
    let failedCount = 0;

    for (const c of targetContacts) {
      const filled = vars.map((v) => String(v).replaceAll('{{name}}', c.name || 'Partner').replaceAll('{{company}}', c.company || 'your team'));
      let rendered = tpl?.body || templateName;
      filled.forEach((val, idx) => { rendered = rendered.replaceAll(`{{${idx + 1}}}`, val); });
      rendered = rendered.replaceAll('{{1}}', c.name || 'there').replaceAll('{{2}}', c.company || 'your team').replaceAll('{{3}}', '/showcase/demo');

      const components = filled.length ? [{ type: 'body', parameters: filled.map((p) => ({ type: 'text', text: p })) }] : [];
      const rSend = await sendTemplateMessage(wa, c.phone, { templateName, languageCode: tpl?.language || 'en_US', components });
      if (rSend.success) {
        sentCount += 1;
        if (rSend.simulated) deliveredCount += 1;
        const m = insert('waMessages', {
          contactId: c.id,
          direction: 'outbound',
          type: 'template',
          templateName,
          body: rendered,
          wamid: rSend.messageId,
          simulated: !!rSend.simulated,
          status: rSend.simulated ? 'delivered' : 'sent',
          timestamp: new Date().toISOString(),
        });
        update('waContacts', c.id, { lastMessageText: rendered, lastMessageAt: m.timestamp });
      } else {
        failedCount += 1;
      }
    }

    const row = insert('waCampaigns', {
      name,
      listId: list?.id || '',
      listName: list?.name || 'All opted-in contacts',
      templateName,
      status: 'completed',
      totalRecipients: targetContacts.length,
      sent: sentCount,
      delivered: deliveredCount,
      read: 0,
      failed: failedCount,
      completedAt: new Date().toISOString(),
    });
    broadcast('campaign', row);
    res.json(row);
  });

  r.delete('/campaigns/:id', (req, res) => res.json({ ok: remove('waCampaigns', req.params.id) }));

  // Media Library
  r.get('/media', (_req, res) => res.json(col('waMedia')));
  r.post('/media', (req, res) => {
    const title = str(req.body.title, 120);
    const url = str(req.body.url, 400);
    if (!title || !url) return res.status(400).json({ error: 'Media title and URL are required' });
    res.json(insert('waMedia', { title, url, type: str(req.body.type || 'image', 20) }));
  });
  r.delete('/media/:id', (req, res) => res.json({ ok: remove('waMedia', req.params.id) }));

  // Webhook Logs
  r.get('/webhook-logs', (_req, res) => res.json(col('waWebhookLogs').slice(0, 50)));

  return r;
}
