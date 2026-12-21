import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { getRedis, isRedisReady } from './redisClient.js';
import { isAllowedOrigin } from './security.js';

let io = null;

export function getRealtimeClientCount() {
  return io?.engine?.clientsCount || 0;
}

/** Every open socket is checked again this often, so a disabled, logged-out or expired login loses live data. */
const RECHECK_MS = Number(process.env.REALTIME_RECHECK_MS) || 60e3;
const MAX_ROOMS = 60;

/** A page that sends far more messages than ours ever do is cut off. */
function limitMessages(socket, max = 40, windowMs = 10e3) {
  let count = 0;
  let since = Date.now();
  socket.use((_packet, next) => {
    if (Date.now() - since > windowMs) { since = Date.now(); count = 0; }
    count += 1;
    if (count > max) return socket.disconnect(true);
    next();
  });
}

const okId = (v, max = 64) => typeof v === 'string' && v.length > 0 && v.length <= max && /^[\w.-]+$/.test(v);

/** `identify(token)` returns { decoded, ... } or null; it is async because logouts are stored in Redis. */
async function trackLogin(socket, identify, roomsFor) {
  const token = String(socket.handshake.auth?.token || '').slice(0, 4000);
  let who = token ? await identify(token) : null;
  for (const room of roomsFor(who)) socket.join(room);
  if (token && !who) socket.emit('session:expired');
  if (who) {
    const timer = setInterval(async () => {
      const now = await identify(token).catch(() => who);
      if (now && String(roomsFor(now)) === String(roomsFor(who))) { who = now; return; }
      socket.emit('session:expired');
      socket.disconnect(true);
    }, RECHECK_MS);
    timer.unref?.();
    socket.on('disconnect', () => clearInterval(timer));
  }
  return () => who;
}

export function initRealtime(httpServer, { identify, canWatchOrder, isHighLoad } = {}) {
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
    maxHttpBufferSize: 16384, // browsers only send ids; nothing larger is needed
  });

  // Enable Redis adapter when Redis is connected so multiple server instances sync cleanly.
  if (isRedisReady()) {
    try {
      const pub = getRedis().duplicate();
      const sub = getRedis().duplicate();
      Promise.all([pub.connect(), sub.connect()]).then(() => {
        io.adapter(createAdapter(pub, sub, { key: 'socket.io:website' }));
      }).catch(() => {});
    } catch {}
  }

  io.on('connection', (socket) => {
    limitMessages(socket);
    // Handlers are attached at once and wait for the login check, so an early message is not lost.
    const login = trackLogin(socket, identify || (async () => null), (who) => (who?.role === 'admin' ? ['admins'] : who?.sub ? [`user:${who.sub}`] : [])).catch(() => () => null);
    // Accepts an order id (older pages) or { id, k } where k is the key from the order link.
    socket.on('watch:order', async (msg, reply) => {
      const id = typeof msg === 'string' ? msg : msg?.id;
      const who = (await login)();
      const ok = okId(id) && socket.rooms.size < MAX_ROOMS && Boolean(canWatchOrder?.(id, { who, key: typeof msg?.k === 'string' ? msg.k : '' }));
      if (ok) socket.join(`order:${id}`);
      if (typeof reply === 'function') reply({ ok });
    });
    socket.on('watch:store', () => socket.join('store'));
    socket.on('watch:workspace', async () => {
      if ((await login)()?.role === 'admin') socket.join('workspace');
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
