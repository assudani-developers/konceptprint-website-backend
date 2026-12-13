import { col, drainOutboxBatch, findById, getRoot, getSettings, insert, update, upsertRowDirect } from './db.js';
import { enqueueJob, onDeadLetter, registerJobHandler } from './infra/redisClient.js';
import { emitRealtime } from './infra/realtime.js';
import { currentRequestId, logStructured } from './infra/observability.js';
import { sendMail } from './mailer.js';
import { createShiprocketShipment } from './shiprocket.js';
import { sendMetaCapiEvent } from './metaCapi.js';
import { cleanPhone, sendInteractiveButtonsMessage, sendTextMessage } from '../services/metaWhatsapp.js';

let workersBooted = false;
let outboxTimer = null;
let outboxRunning = false;

export async function nudgeOutboxDispatcher() {
  if (outboxRunning) return;
  outboxRunning = true;
  try {
    await drainOutboxBatch({ limit: 25, enqueueFn: enqueueJob });
  } catch (err) {
    logStructured('warn', 'outbox_drain_error', { error: err.message });
  } finally {
    outboxRunning = false;
  }
}

export function startOutboxDispatcher(intervalMs = 15000) {
  if (outboxTimer) return;
  nudgeOutboxDispatcher().catch(() => {});
  outboxTimer = setInterval(() => {
    nudgeOutboxDispatcher().catch(() => {});
  }, intervalMs);
  outboxTimer.unref?.();
}

export function stopOutboxDispatcher() {
  if (outboxTimer) {
    clearInterval(outboxTimer);
    outboxTimer = null;
  }
}

export function registerBackgroundWorkers() {
  if (workersBooted) return;
  workersBooted = true;

  // Email delivery worker
  registerJobHandler('mail', async (payload) => {
    if (!payload?.to || !payload?.subject) return;
    await sendMail(payload);
  });

  // Shiprocket async shipment creation worker (never runs synchronously inside payment webhooks)
  registerJobHandler('shiprocket_create', async ({ orderId }) => {
    const order = findById('orders', orderId);
    if (!order || order.status === 'cancelled' || order.shiprocketOrderId) return;
    const res = await createShiprocketShipment(order);
    if (res?.skipped) return;
    const patch = {
      shiprocketOrderId: res.order_id || res.orderId || undefined,
      shiprocketShipmentId: res.shipment_id || res.shipmentId || undefined,
      trackingId: res.awb_code || order.trackingId || '',
      courier: res.courier_name || order.courier || '',
    };
    const out = update('orders', order.id, patch);
    await upsertRowDirect('orders', out).catch(() => {});
    emitRealtime('admins', 'order:updated', { id: order.id, status: out.status, shiprocketOrderId: patch.shiprocketOrderId });
  });

  // Meta Conversions API (CAPI) worker with SHA-256 PII + deduplication event_id
  registerJobHandler('meta_capi', async ({ orderId, eventName = 'Purchase', eventId, clientIp = '', userAgent = '' }) => {
    const order = findById('orders', orderId);
    if (!order) return;
    await sendMetaCapiEvent({ eventName, eventId, order, clientIp, userAgent });
  });

  // Meta WhatsApp async order confirmation / interactive COD verification worker
  registerJobHandler('wa_order_confirm', async ({ orderId, mode = 'confirm' }) => {
    const order = findById('orders', orderId);
    if (!order || order.status === 'cancelled') return;
    const phone = cleanPhone(order.address?.phone || '');
    if (!phone || phone.length < 10) return;

    const contact = col('waContacts').find((c) => cleanPhone(c.phone) === phone);
    if (contact && contact.optedIn === false) return; // Strict STOP opt-out respect

    const waRoot = getRoot('whatsapp') || {};
    const storeName = getSettings().storeName || 'Koncept Print';
    const orderUrl = `${process.env.STORE_URL || 'https://konceptprint-website-frontend.vercel.app'}/order/${order.id}${order.viewToken ? `?k=${encodeURIComponent(order.viewToken)}` : ''}`;

    let sent;
    if (mode === 'cod_verify') {
      sent = await sendInteractiveButtonsMessage(waRoot, phone, {
        bodyText: `Hi ${order.address?.name || 'there'}, please confirm your Cash on Delivery order *${order.number}* worth ₹${order.total} at ${storeName}.\n\nTap Confirm below so we start pre-press & dispatch.`,
        footerText: 'Reply STOP to opt out',
        buttons: [
          { id: `COD_CONFIRM:${order.number}`, title: 'Confirm COD Order' },
          { id: `COD_CANCEL:${order.number}`, title: 'Cancel Order' },
        ],
      });
    } else {
      sent = await sendTextMessage(
        waRoot,
        phone,
        `Thank you for your order *${order.number}* (₹${order.total}) at ${storeName}! Our studio will share your pre-press proof shortly.\nTrack live: ${orderUrl}\n\nReply STOP to opt out.`,
      );
    }

    if (!sent?.success) {
      throw new Error(sent?.error || 'WhatsApp dispatch failed');
    }
    if (contact) {
      insert('waMessages', {
        contactId: contact.id,
        direction: 'outbound',
        type: mode === 'cod_verify' ? 'interactive' : 'text',
        body: mode === 'cod_verify' ? `[COD Confirm Prompt] ${order.number}` : `Order ${order.number} confirmed`,
        wamid: sent.messageId,
        simulated: !!sent.simulated,
        status: sent.simulated ? 'delivered' : 'sent',
        timestamp: new Date().toISOString(),
      });
    }
  });

  // Dead-Letter Queue (DLQ) critical admin alert when retries exhaust (e.g. Shiprocket wallet ₹0)
  onDeadLetter(async (entry) => {
    try {
      insert('errorLogs', {
        service: 'website-backend:dlq',
        requestId: entry.correlationId || currentRequestId() || '',
        message: `Queue job ${entry.type} moved to DLQ after ${entry.attempts} attempts: ${entry.error}`,
        meta: entry,
      });
      emitRealtime('admins', 'dlq:alert', {
        type: entry.type,
        error: entry.error,
        failedAt: entry.failedAt,
      });
      const adminEmail = getSettings().email;
      if (adminEmail && entry.type !== 'mail') {
        await sendMail({
          to: adminEmail,
          subject: `[CRITICAL DLQ ALERT] ${entry.type} failed permanently`,
          text: `A background job (${entry.type}) failed after ${entry.attempts} retries and was placed in the Dead Letter Queue.\n\nError: ${entry.error}\nPayload: ${JSON.stringify(entry.payload || {})}\nTime: ${entry.failedAt}`,
        }).catch(() => {});
      }
    } catch {}
  });
}
