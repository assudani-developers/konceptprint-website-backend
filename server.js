import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { loadDb, close, insert, findById, getSnapshot, getPool } from './lib/db.js';
import { identifyToken, requireAdmin } from './lib/auth.js';
import {
  corsMiddleware,
  createErrorTracker,
  sanitizeRequestMiddleware,
  securityHeadersMiddleware,
} from './lib/infra/security.js';
import { closeRedis, createSmartRateLimiter, getQueueStats, isRedisReady } from './lib/infra/redisClient.js';
import { compressionMiddleware } from './lib/infra/compress.js';
import { getLatencySummary, requestObservabilityMiddleware } from './lib/infra/observability.js';
import { crawlMonitorMiddleware } from './lib/infra/crawlLog.js';
import { getRealtimeClientCount, initRealtime } from './lib/infra/realtime.js';
import { syncActiveShipments } from './lib/shipments.js';
import { runJsonBackup } from './lib/infra/backup.js';
import authRoutes from './routes/auth.js';
import catalogRoutes from './routes/catalog.js';
import orderRoutes from './routes/orders.js';
import quoteRoutes from './routes/quotes.js';
import showcaseRoutes from './routes/showcases.js';
import uploadRoutes, { UPLOAD_DIR } from './routes/uploads.js';
import adminRoutes from './routes/admin.js';
import { mayViewOrder } from './lib/orderAccess.js';
import { startLiveUpdates } from './lib/live.js';
import paymentRoutes, { sweepUnpaid } from './routes/payments.js';
import shippingRoutes from './routes/shipping.js';
import { createWaRouter, createWaWebhookRouter } from './routes/wa.js';
import { registerBackgroundWorkers, startOutboxDispatcher, stopOutboxDispatcher } from './lib/workers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, '..', 'backups');

await loadDb();
registerBackgroundWorkers();
startOutboxDispatcher(15000);

const app = express();
const server = http.createServer(app);
let isShuttingDown = false;
let activeHttpRequests = 0;

function getLoadStatus() {
  const memRssMb = Math.round(process.memoryUsage().rss / 1048576);
  const socketCount = getRealtimeClientCount();
  const reqPerMin = getLatencySummary().reqPerMin || 0;
  const highLoad =
    activeHttpRequests >= (Number(process.env.HIGH_LOAD_HTTP) || 35) ||
    memRssMb >= (Number(process.env.HIGH_LOAD_MEM_MB) || 900) ||
    socketCount >= (Number(process.env.HIGH_LOAD_SOCKETS) || 150) ||
    reqPerMin >= (Number(process.env.HIGH_LOAD_RPM) || 500);
  return { level: highLoad ? 'high' : 'normal', highLoad, activeHttpRequests, memRssMb, socketCount, reqPerMin };
}

initRealtime(server, {
  identify: identifyToken,
  canWatchOrder: (id, { who, key }) => mayViewOrder(findById('orders', id), { key, user: who?.role === 'customer' ? who.row : null, token: who }),
  isHighLoad: () => getLoadStatus().highLoad,
});
startLiveUpdates();

export const errorTracker = createErrorTracker({
  serviceName: 'website-backend',
  onRecord: async (entry) => {
    try { insert('errorLogs', entry); } catch {}
  },
});

app.disable('x-powered-by');
app.set('trust proxy', 'loopback');
app.use(requestObservabilityMiddleware());
app.use((req, res, next) => {
  if (isShuttingDown && req.path !== '/api/health') {
    res.setHeader('Connection', 'close');
    return res.status(503).json({ error: 'Server is gracefully restarting. Please retry shortly.' });
  }
  activeHttpRequests += 1;
  res.setHeader('X-Server-Load', getLoadStatus().highLoad ? 'high' : 'normal');
  res.on('finish', () => { activeHttpRequests = Math.max(0, activeHttpRequests - 1); });
  res.on('close', () => { activeHttpRequests = Math.max(0, activeHttpRequests - 1); });
  next();
});
app.use(securityHeadersMiddleware());
app.use(compressionMiddleware());
app.use(corsMiddleware());
app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: false }));
app.use(sanitizeRequestMiddleware);
app.use(crawlMonitorMiddleware());

app.use('/uploads', express.static(UPLOAD_DIR, {
  maxAge: '30d',
  setHeaders: (res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; media-src 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=86400');
  },
}));

app.get('/', (_req, res) => res.json({ service: 'Koncept Print API', health: '/api/health' }));
app.get('/api/health', async (_req, res) => {
  if (isShuttingDown) {
    return res.status(503).json({ ok: false, draining: true, activeRequests: activeHttpRequests });
  }
  let pgOk = false;
  try {
    await getPool().query('SELECT 1');
    pgOk = true;
  } catch {}
  res.status(pgOk ? 200 : 503).json({
    ok: pgOk,
    service: 'koncept-print-api',
    postgres: pgOk,
    redis: isRedisReady(),
    queue: await getQueueStats(),
    load: getLoadStatus(),
    uptimeSec: Math.round(process.uptime()),
  });
});

// Generous authenticated admin limiter so normal daily admin workflows stay smooth while blocking abuse.
app.use('/api/admin', createSmartRateLimiter({ tier: 'admin', windowMs: 60e3, max: 400, banAfterHits: 1200, banSeconds: 600 }));
app.use('/api/auth', authRoutes);
app.use('/api', createSmartRateLimiter({ tier: 'public', windowMs: 60e3, max: 240, banAfterHits: 700, banSeconds: 600 }), catalogRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/quotes', quoteRoutes);
app.use('/api/showcases', showcaseRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/shipping', shippingRoutes);
const requireWaAccess = (req, res, next) => (['owner', 'manager', 'sales'].includes(req.admin?.role || 'owner') ? next() : res.status(403).json({ error: 'WhatsApp CRM requires owner, manager, or sales permissions.' }));

app.use('/api/admin', adminRoutes);
app.use('/api/admin/wa', requireAdmin, requireWaAccess, createWaRouter());
app.use('/api/webhook/whatsapp', createWaWebhookRouter());
app.use('/api/wa', requireAdmin, requireWaAccess, createWaRouter());

app.use((req, res) => res.status(404).json({ error: `No route ${req.method} ${req.path}` }));
app.use(errorTracker.middleware);

const PORT = Number(process.env.PORT) || 5050;
// Prevent slowloris / idle keep-alive sockets from pinning server RAM under high traffic.
server.keepAliveTimeout = 15000;
server.headersTimeout = 20000;
server.requestTimeout = 30000;
server.listen(PORT, () => {
  console.log(`Koncept Print API (PG + Redis + Socket.io) -> http://localhost:${PORT}`);
  if (typeof process.send === 'function') process.send('ready');
});

// Background tasks: payment reconciliation + rolling gzip DB backup
const sweepTimer = setInterval(() => sweepUnpaid().catch((e) => console.error('Payment sweep failed:', e.message)), 5 * 60e3);
sweepTimer.unref?.();
const courierTimer = setInterval(() => syncActiveShipments().catch((e) => console.error('Courier sync failed:', e.message)), 30 * 60e3);
courierTimer.unref?.();
const backupTimer = setInterval(() => {
  runJsonBackup({ backupDir: BACKUP_DIR, serviceName: 'website-backend', getSnapshot }).catch((e) => console.error('Backup failed:', e.message));
}, 6 * 3600e3);
backupTimer.unref?.();

async function shutdown(sig) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[website-backend] graceful shutdown started (${sig}), waiting for in-flight requests...`);
  clearInterval(sweepTimer);
  clearInterval(courierTimer);
  clearInterval(backupTimer);
  stopOutboxDispatcher();

  await new Promise((resolve) => {
    const forceTimer = setTimeout(() => {
      server.closeAllConnections?.();
      resolve();
    }, 10000);
    server.close(() => {
      clearTimeout(forceTimer);
      resolve();
    });
    server.closeIdleConnections?.();
  });

  await close();
  await closeRedis();
  console.log('[website-backend] clean exit.');
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
