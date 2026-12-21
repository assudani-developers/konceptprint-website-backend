import crypto from 'crypto';
import helmet from 'helmet';
import cors from 'cors';

export function securityHeadersMiddleware() {
  const isProd = process.env.NODE_ENV === 'production';
  return helmet({
    contentSecurityPolicy: false,
    frameguard: { action: 'deny' },
    hsts: isProd ? { maxAge: 31536000, includeSubDomains: true } : false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });
}

export function isAllowedOrigin(origin, envList, isProd) {
  if (!origin) return true;
  if (envList.includes(origin)) return true;
  if (/^https:\/\/([a-z0-9-]+\.)?(piyushassudani\.in|konceptprint\.(in|com)|flowkase\.pages\.dev)$/i.test(origin)) return true;
  if (/^https:\/\/konceptprint(?:-[a-z0-9-]+)*\.vercel\.app$/i.test(origin)) return true;
  if ((!isProd || process.env.ALLOW_LOCALHOST_CORS === 'true') && /^https?:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?$/.test(origin)) {
    return true;
  }
  return false;
}

export function corsMiddleware() {
  const envList = (process.env.CORS_ORIGINS || 'http://localhost:3000,http://localhost:3001')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const isProd = process.env.NODE_ENV === 'production';

  return cors({
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Request-Id', 'X-Device-Id', 'X-Order-Key'],
    exposedHeaders: ['X-Server-Load'],
    origin(origin, callback) {
      // Mobile native apps (Flutter/Android), curl, and webhooks do not send a browser Origin header.
      return callback(null, isAllowedOrigin(origin, envList, isProd));
    },
  });
}

const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function deepSanitize(val, depth = 0) {
  if (depth > 14 || val == null) return val;
  if (typeof val === 'string') return val.replace(/\0/g, '');
  if (Array.isArray(val)) return val.map((item) => deepSanitize(item, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (BLOCKED_KEYS.has(k)) continue;
      out[k] = deepSanitize(v, depth + 1);
    }
    return out;
  }
  return val;
}

export function sanitizeRequestMiddleware(req, _res, next) {
  req.requestId = String(req.headers['x-request-id'] || crypto.randomUUID()).slice(0, 64);
  if (req.body && typeof req.body === 'object') req.body = deepSanitize(req.body);
  if (req.query && typeof req.query === 'object') {
    for (const k of Object.keys(req.query)) {
      if (BLOCKED_KEYS.has(k)) delete req.query[k];
      else if (typeof req.query[k] === 'string') req.query[k] = req.query[k].replace(/\0/g, '');
    }
  }
  next();
}

export function validateBody(schema) {
  return (req, res, next) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return res.status(400).json({ error: issue?.message || 'Invalid input.' });
    }
    req.body = parsed.data;
    next();
  };
}

export function createErrorTracker({ serviceName, onRecord }) {
  const recent = [];
  return {
    getRecent: () => recent.slice(0, 100),
    middleware: (err, req, res, _next) => {
      const status = Number(err.status) || 500;
      const entry = {
        id: crypto.randomUUID(),
        service: serviceName,
        level: status >= 500 ? 'error' : 'warn',
        method: req.method,
        path: req.originalUrl || req.path,
        statusCode: status,
        message: err.message || 'Unhandled error',
        stack: process.env.NODE_ENV === 'production' ? '' : String(err.stack || '').slice(0, 2000),
        requestId: req.requestId || '',
        userId: req.admin?.id || req.user?.id || '',
        ip: req.ip || '',
        createdAt: new Date().toISOString(),
      };
      recent.unshift(entry);
      if (recent.length > 200) recent.pop();
      if (status >= 500) console.error(`[${serviceName}] ${entry.method} ${entry.path}:`, err);
      if (onRecord) Promise.resolve(onRecord(entry)).catch(() => {});
      if (res.headersSent) return;
      res.status(status).json({
        error: status >= 500 ? 'Something went wrong. Please try again.' : entry.message,
        requestId: entry.requestId,
      });
    },
  };
}
