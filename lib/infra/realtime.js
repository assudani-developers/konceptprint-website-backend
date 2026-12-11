import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { getRedis, isRedisReady } from './redisClient.js';

let io = null;

export function initRealtime(httpServer, { verifyToken } = {}) {
  const origins = (process.env.CORS_ORIGINS || 'http://localhost:3000,http://localhost:3001')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

  io = new Server(httpServer, {
    cors: {
      origin: (origin, cb) => {
        if (!origin || origins.includes(origin) || (process.env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
          return cb(null, true);
        }
        return cb(null, false);
      },
      credentials: true,
    },
    transports: ['websocket', 'polling'],
  });

  // Enable Redis adapter when Redis is connected so multiple server instances sync cleanly.
  if (isRedisReady()) {
    try {
      const pub = getRedis().duplicate();
      const sub = getRedis().duplicate();
      Promise.all([pub.connect(), sub.connect()]).then(() => {
        io.adapter(createAdapter(pub, sub));
      }).catch(() => {});
    } catch {}
  }

  io.on('connection', (socket) => {
    const token = socket.handshake.auth?.token || '';
    const decoded = verifyToken ? verifyToken(token) : null;
    if (decoded?.role === 'admin') socket.join('admins');
    if (decoded?.role === 'customer' && decoded.sub) socket.join(`user:${decoded.sub}`);
    socket.on('watch:order', (orderId) => {
      if (typeof orderId === 'string' && orderId.length <= 64) socket.join(`order:${orderId}`);
    });
    socket.on('watch:workspace', () => {
      if (decoded?.role === 'admin') socket.join('workspace');
    });
  });

  return io;
}

export function emitRealtime(room, event, payload) {
  if (!io) return;
  try {
    if (room) io.to(room).emit(event, payload);
    else io.emit(event, payload);
  } catch {}
}
