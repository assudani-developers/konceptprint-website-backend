import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { findById } from './db.js';
import { isTokenRevoked, revokeTokenId } from './infra/redisClient.js';

const localSecret = crypto.randomBytes(32).toString('hex');

function getJwtSecret() {
  const s = process.env.JWT_SECRET;
  if (!s && process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET environment variable must be set in production.');
  }
  // Never a key written in the code: anyone who reads the repo could then make an admin login.
  return s || localSecret;
}

/** Changes whenever the password does, so every login made with the old password stops working. */
const passwordVersion = (t) => {
  // Signed links (invoices, email checks) belong to no login.
  if (!t.sub) return undefined;
  const row = findById(t.role === 'customer' ? 'users' : 'admins', t.sub);
  return crypto.createHash('sha256').update(String(row?.passwordHash || '') + (row?.loginEpoch || '')).digest('hex').slice(0, 16);
};

/**
 * What to save when someone proves with a code that an email is theirs. An account made with a mobile number
 * carries an email nobody checked. If its real owner turns up, the number and its logins lose access.
 */
export function emailProven(user, req) {
  const t = readTokenFromReq(req);
  const samePerson = t?.role === 'customer' && t.sub === user.id;
  const taken = user.emailVerified === false && user.phoneVerified && !samePerson;
  return { emailVerified: true, ...(taken ? { phoneVerified: '', loginEpoch: Date.now() } : {}) };
}

export const signToken = (payload, expiresIn = '30d') =>
  jwt.sign({ jti: crypto.randomUUID(), pv: passwordVersion(payload), ...payload }, getJwtSecret(), { expiresIn });

export function verifyJwt(token) {
  if (!token) return null;
  try {
    const t = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
    // Logins from before this check carry no version and run out on their own.
    return t.pv !== undefined && t.pv !== passwordVersion(t) ? null : t;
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

/** Who a live connection belongs to: the same checks as an API call, or null. */
export async function identifyToken(token) {
  const t = verifyJwt(token);
  if (!t || (await isTokenRevoked(t.jti))) return null;
  const row = findById(t.role === 'customer' ? 'users' : 'admins', t.sub);
  return row && row.active !== false ? { role: t.role, sub: t.sub, row } : null;
}

export const publicUser = (u) => {
  if (!u) return null;
  const { passwordHash, loginEpoch, ...rest } = u;
  return { ...rest, hasPassword: Boolean(passwordHash) };
};
