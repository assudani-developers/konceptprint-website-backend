// Who may see or act on an order. HTTP routes, payments and live updates all ask here.
import crypto from 'crypto';
import { findById } from './db.js';
import { storeUrl } from './storeUrl.js';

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

/** One line for the order email when this order also opened an account. The password itself is never mailed. */
export const loginNote = (o) => (o.newAccount ? `\n\nYour account: log in at ${storeUrl()}/login with ${o.address?.email} and the password you chose. Forgot it? ${storeUrl()}/forgot-password` : '');

export const orderLink = (o) => `${storeUrl()}/order/${o.id}${o.viewToken ? `?k=${o.viewToken}` : ''}`;
