import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { loadDb, close, insert, getSnapshot, getPool } from './lib/db.js';
import { verifyJwt, requireAdmin } from './lib/auth.js';
import {
  corsMiddleware,
  createErrorTracker,
  sanitizeRequestMiddleware,
  securityHeadersMiddleware,
} from './lib/infra/security.js';
import { closeRedis, createSmartRateLimiter, getQueueStats, isRedisReady } from './lib/infra/redisClient.js';
import { crawlMonitorMiddleware } from './lib/infra/crawlLog.js';
import { initRealtime } from './lib/infra/realtime.js';
import { runJsonBackup } from './lib/infra/backup.js';
import authRoutes from './routes/auth.js';
import catalogRoutes from './routes/catalog.js';
import orderRoutes from './routes/orders.js';
import quoteRoutes from './routes/quotes.js';
import showcaseRoutes from './routes/showcases.js';
import uploadRoutes, { UPLOAD_DIR } from './routes/uploads.js';
import adminRoutes from './routes/admin.js';
import paymentRoutes, { sweepUnpaid } from './routes/payments.js';
import shippingRoutes from './routes/shipping.js';
import { createWaRouter, createWaWebhookRouter } from './routes/wa.js';
import { registerBackgroundWorkers } from './lib/workers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, '..', 'backups');

await loadDb();
registerBackgroundWorkers();

const app = express();
const server = http.createServer(app);
initRealtime(server, { verifyToken: verifyJwt });

export const errorTracker = createErrorTracker({
  serviceName: 'website-backend',
  onRecord: async (entry) => {
    try { insert('errorLogs', entry); } catch {}
  },
});

app.disable('x-powered-by');
app.set('trust proxy', 'loopback');
app.use(securityHeadersMiddleware());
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
  },
}));

app.get('/', (_req, res) => res.json({ service: 'Koncept Print API', health: '/api/health' }));
app.get('/api/health', async (_req, res) => {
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
server.listen(PORT, () => console.log(`Koncept Print API (PG + Redis + Socket.io) -> http://localhost:${PORT}`));

// Background tasks: payment reconciliation + rolling gzip DB backup
setInterval(() => sweepUnpaid().catch((e) => console.error('Payment sweep failed:', e.message)), 5 * 60e3).unref();
setInterval(() => {
  runJsonBackup({ backupDir: BACKUP_DIR, serviceName: 'website-backend', getSnapshot }).catch((e) => console.error('Backup failed:', e.message));
}, 6 * 3600e3).unref();

async function shutdown(sig) {
  console.log(`[website-backend] shutting down (${sig})...`);
  server.closeAllConnections?.();
  server.close();
  await close();
  await closeRedis();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
