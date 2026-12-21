// Who may see or act on an order. HTTP routes, payments and live updates all ask here.
import crypto from 'crypto';
import { findById } from './db.js';

/** An email typed at checkout is not proof of ownership, so an unverified account only gets the orders it placed. */
export function ownsOrder(order, user) {
  if (!order || !user) return false;
  if (order.userId && order.userId === user.id) return true;
  const email = String(order.address?.email || '').toLowerCase();
  return Boolean(email) && user.emailVerified !== false && email === String(user.email || '').toLowerCase();
}

function sameKey(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Orders from before view keys existed (no viewToken) stay open to anyone holding the link. */
export function mayViewOrder(order, { key = '', user = null, token = null } = {}) {
  if (!order) return false;
  if (!order.viewToken || sameKey(order.viewToken, key) || ownsOrder(order, user)) return true;
  return token?.role === 'admin' && findById('admins', token.sub)?.active !== false && Boolean(findById('admins', token.sub));
}

export const orderLink = (o) => `${process.env.STORE_URL || ''}/order/${o.id}${o.viewToken ? `?k=${o.viewToken}` : ''}`;
