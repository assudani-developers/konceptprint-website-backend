import { drainOutboxBatch, findById, getSettings, insert } from './db.js';
import { enqueueJob, onDeadLetter, registerJobHandler } from './infra/redisClient.js';
import { emitRealtime } from './infra/realtime.js';
import { currentRequestId, logStructured } from './infra/observability.js';
import { sendMail } from './mailer.js';
import { shiprocketConfigured } from './shiprocket.js';
import { cancelShipmentFor, createShipmentFor } from './shipments.js';
import { sendMetaCapiEvent } from './metaCapi.js';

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
    if (!shiprocketConfigured() || getSettings().shiprocketAutoCreate === false) return;
    await createShipmentFor(orderId);
  });
  registerJobHandler('shiprocket_cancel', async ({ orderId }) => {
    await cancelShipmentFor(orderId);
  });

  // Meta Conversions API (CAPI) worker with SHA-256 PII + deduplication event_id
  registerJobHandler('meta_capi', async ({ orderId, eventName = 'Purchase', eventId, clientIp = '', userAgent = '' }) => {
    const order = findById('orders', orderId);
    // Order details go to Meta only when the customer allowed marketing.
    if (!order || order.adsConsent !== true) return;
    await sendMetaCapiEvent({ eventName, eventId, order, clientIp, userAgent });
  });

  // WhatsApp sending was removed. Jobs queued before that are simply finished, so they do not fail forever.
  registerJobHandler('wa_order_confirm', async () => {});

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
