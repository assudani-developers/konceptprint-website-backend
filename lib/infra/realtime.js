import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { getRedis, isRedisReady } from './redisClient.js';
import { isAllowedOrigin } from './security.js';

let io = null;

export function getRealtimeClientCount() {
  return io?.engine?.clientsCount || 0;
}

export function initRealtime(httpServer, { verifyToken, isHighLoad } = {}) {
  const origins = (process.env.CORS_ORIGINS || 'http://localhost:3000,http://localhost:3001')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const isProd = process.env.NODE_ENV === 'production';

  io = new Server(httpServer, {
    cors: {
      origin: (origin, cb) => cb(null, isAllowedOrigin(origin, origins, isProd)),
      credentials: true,
    },
    transports: ['websocket', 'polling'],
    pingTimeout: 20000,
    pingInterval: 25000,
    connectTimeout: 10000,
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

    // Only shed idle sockets after 10 minutes when the server is actually under high load;
    // under normal traffic, keep connections alive seamlessly.
    let idleTimer = null;
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (typeof isHighLoad === 'function' && !isHighLoad()) {
          armIdle();
          return;
        }
        try { socket.emit('session:idle', { reason: 'high_load_idle' }); } catch {}
        socket.disconnect(true);
      }, 10 * 60e3);
      idleTimer.unref?.();
    };
    armIdle();
    socket.onAny(() => armIdle());
    socket.conn?.on?.('heartbeat', () => armIdle());
    socket.on('disconnect', () => clearTimeout(idleTimer));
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
