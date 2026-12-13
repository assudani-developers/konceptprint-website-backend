import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { findById } from './db.js';
import { isTokenRevoked, revokeTokenId } from './infra/redisClient.js';

function getJwtSecret() {
  const s = process.env.JWT_SECRET;
  if (!s && process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET environment variable must be set in production.');
  }
  return s || 'koncept-print-dev-only-key';
}

export const signToken = (payload, expiresIn = '30d') =>
  jwt.sign({ jti: crypto.randomUUID(), ...payload }, getJwtSecret(), { expiresIn });

export function verifyJwt(token) {
  if (!token) return null;
  try {
    return jwt.verify(token, getJwtSecret());
  } catch {
    return null;
  }
}

export function readTokenFromReq(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  return verifyJwt(h.slice(7));
}

export async function revokeRequestToken(req) {
  const t = readTokenFromReq(req);
  if (!t?.jti) return;
  const ttl = t.exp ? Math.max(60, t.exp - Math.floor(Date.now() / 1000)) : 30 * 86400;
  await revokeTokenId(t.jti, ttl);
}

export async function optionalUser(req, _res, next) {
  const t = readTokenFromReq(req);
  if (t?.role === 'customer' && !(await isTokenRevoked(t.jti))) {
    const u = findById('users', t.sub);
    req.user = u && u.active !== false ? u : null;
  }
  next();
}

export async function requireUser(req, res, next) {
  const t = readTokenFromReq(req);
  if (!t || t.role !== 'customer' || (await isTokenRevoked(t.jti))) {
    return res.status(401).json({ error: 'Please log in to continue.' });
  }
  const found = findById('users', t.sub);
  const user = found && found.active !== false ? found : null;
  if (!user) return res.status(401).json({ error: 'Please log in to continue.' });
  req.user = user;
  req.auth = t;
  next();
}

export async function requireAdmin(req, res, next) {
  const t = readTokenFromReq(req);
  if (!t || t.role !== 'admin' || (await isTokenRevoked(t.jti))) {
    return res.status(401).json({ error: 'Admin login required.' });
  }
  const admin = findById('admins', t.sub);
  if (!admin || admin.active === false) return res.status(401).json({ error: 'Admin login required.' });
  req.admin = admin;
  req.auth = t;
  next();
}

export const publicUser = (u) => {
  if (!u) return null;
  const { passwordHash, ...rest } = u;
  return { ...rest, hasPassword: Boolean(passwordHash) };
};
