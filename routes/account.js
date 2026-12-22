// Extra account features: named wishlists with share links, wallet, and login by mobile OTP.
import crypto from 'crypto';
import { Router } from 'express';
import { col, findById, insert, uid, update } from '../lib/db.js';
import { publicUser, requireUser, signToken } from '../lib/auth.js';
import { rateLimit } from '../lib/rateLimit.js';
import { firebaseConfig, verifiedPhone } from '../lib/firebasePhone.js';
import { walletView } from '../lib/wallet.js';
import { getSettings } from '../lib/db.js';
import { findLogin, mergeDeviceIntoUser, reqDeviceId } from './auth.js';

const r = Router();
const s = (v, n = 200) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const MAX_LISTS = 20;
const MAX_ITEMS = 200;

// ---------- Wishlists ----------
// "My wishlist" (the hearts) stays in user.wishlist. Lists the customer makes are in user.wishLists.
const allLists = (u) => [
  { id: 'main', name: u.wishlistName || 'My wishlist', items: u.wishlist || [], shareToken: u.wishlistShare || '' },
  ...(u.wishLists || []),
];
const saveList = (u, list) => (list.id === 'main'
  ? update('users', u.id, { wishlist: list.items, wishlistName: list.name, wishlistShare: list.shareToken })
  : update('users', u.id, { wishLists: (u.wishLists || []).map((x) => (x.id === list.id ? list : x)) }));
const answer = (res, u) => res.json({ lists: allLists(findById('users', u.id)) });
const ids = (v) => (Array.isArray(v) ? [...new Set(v.map((x) => s(String(x), 64)).filter(Boolean))].slice(0, MAX_ITEMS) : []);
const listOf = (req, res) => {
  const list = allLists(req.user).find((x) => x.id === req.params.id);
  if (!list) res.status(404).json({ error: 'This wishlist no longer exists.' });
  return list ? { ...list } : null;
};

r.get('/wishlists', requireUser, (req, res) => answer(res, req.user));
r.post('/wishlists', requireUser, (req, res) => {
  const name = s(req.body.name, 60);
  if (!name) return res.status(400).json({ error: 'Give your wishlist a name.' });
  if ((req.user.wishLists || []).length >= MAX_LISTS) return res.status(400).json({ error: `You can make up to ${MAX_LISTS} wishlists.` });
  update('users', req.user.id, { wishLists: [...(req.user.wishLists || []), { id: uid(), name, items: ids(req.body.items), shareToken: '' }] });
  answer(res, req.user);
});
r.patch('/wishlists/:id', requireUser, (req, res) => {
  const list = listOf(req, res);
  if (!list) return;
  const name = s(req.body.name, 60);
  if (!name) return res.status(400).json({ error: 'Give your wishlist a name.' });
  saveList(req.user, { ...list, name });
  answer(res, req.user);
});
r.delete('/wishlists/:id', requireUser, (req, res) => {
  if (req.params.id === 'main') return res.status(400).json({ error: 'Your main wishlist cannot be deleted. You can empty it instead.' });
  if (!listOf(req, res)) return;
  update('users', req.user.id, { wishLists: (req.user.wishLists || []).filter((x) => x.id !== req.params.id) });
  answer(res, req.user);
});
/** Adds products to a list; with `from` they are moved out of that other list. */
r.post('/wishlists/:id/items', requireUser, (req, res) => {
  const list = listOf(req, res);
  if (!list) return;
  const add = ids(req.body.items);
  const items = [...new Set([...list.items, ...add])];
  if (items.length > MAX_ITEMS) return res.status(400).json({ error: `A wishlist can hold ${MAX_ITEMS} products.` });
  saveList(req.user, { ...list, items });
  const from = req.body.from && req.body.from !== list.id && allLists(findById('users', req.user.id)).find((x) => x.id === req.body.from);
  if (from) saveList(findById('users', req.user.id), { ...from, items: from.items.filter((x) => !add.includes(x)) });
  answer(res, req.user);
});
r.post('/wishlists/:id/remove', requireUser, (req, res) => {
  const list = listOf(req, res);
  if (!list) return;
  const gone = ids(req.body.items);
  saveList(req.user, { ...list, items: list.items.filter((x) => !gone.includes(x)) });
  answer(res, req.user);
});
/** Nobody can open a list until its owner shares it, and sharing can be switched off again. */
r.post('/wishlists/:id/share', requireUser, (req, res) => {
  const list = listOf(req, res);
  if (!list) return;
  const shareToken = req.body.on === false ? '' : list.shareToken || crypto.randomBytes(12).toString('hex');
  saveList(req.user, { ...list, shareToken });
  answer(res, req.user);
});
r.get('/shared-wishlist/:token', rateLimit({ tier: 'shared-list', windowMs: 10 * 60e3, max: 120 }), (req, res) => {
  const token = s(req.params.token, 40);
  if (token.length === 24) {
    for (const u of col('users')) {
      const list = u.active !== false && allLists(u).find((x) => x.shareToken === token);
      if (list) return res.json({ name: list.name, by: String(u.name || '').split(' ')[0], items: list.items });
    }
  }
  res.status(404).json({ error: 'This wishlist is private or no longer exists.' });
});

// ---------- Wallet ----------
r.get('/wallet', requireUser, (req, res) => res.json(walletView(req.user.id)));

// ---------- Mobile OTP ----------
r.get('/phone-otp/config', (_req, res) => res.json({ enabled: !!firebaseConfig(), config: firebaseConfig() }));

const phoneLimit = rateLimit({ tier: 'phone-otp', windowMs: 15 * 60e3, max: 30, banAfterHits: 60, banSeconds: 900 });
const loggedIn = (req, res, user) => {
  update('users', user.id, { lastLoginAt: new Date().toISOString() });
  const u = mergeDeviceIntoUser(user.id, reqDeviceId(req), req.body?.deviceState) || findById('users', user.id);
  res.json({ ok: true, token: signToken({ sub: u.id, role: 'customer' }), user: publicUser(u) });
};
const digits = (v) => String(v || '').replace(/\D/g, '').slice(-10);

/** Log in with a number that was checked by OTP, or make a new account with it. */
r.post('/phone-otp/login', phoneLimit, async (req, res, next) => {
  try {
    const phone = await verifiedPhone(req.body.idToken);
    const mine = col('users').find((u) => u.phoneVerified === phone);
    if (mine) {
      if (mine.active === false) return res.status(403).json({ error: 'This account is disabled. Please contact us.' });
      if (mine.accountType === 'reseller' && getSettings().resellerEnabled === false) return res.status(403).json({ error: 'Reseller portal access is currently paused.' });
      return loggedIn(req, res, mine);
    }
    // Anyone can type any number in a profile. Such an account opens by OTP only after its owner confirmed the number there.
    const typed = col('users').find((u) => u.active !== false && digits(u.phone) === digits(phone));
    const name = s(req.body.name, 80);
    const email = s(req.body.email, 160).toLowerCase();
    if (!name || !email) {
      return res.json({ needsProfile: true, phone, note: typed ? 'An account already uses this number. Log in to it once with email, then confirm your mobile under Account → Profile. Or make a new account below.' : '' });
    }
    if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
    if (findLogin(email)) return res.status(409).json({ error: 'This email already has an account. Log in with email, then confirm your mobile under Account → Profile.' });
    const user = insert('users', {
      name, email, phone, phoneVerified: phone, accountType: 'personal', company: '', gstin: '',
      addresses: [], wishlist: [], tags: [], active: true, emailVerified: false, passwordHash: null,
    });
    return loggedIn(req, res, user);
  } catch (e) { e.status ? res.status(e.status).json({ error: e.message }) : next(e); }
});

/** Confirms the mobile number of a logged-in customer, so it can be used to log in. */
r.post('/phone-otp/confirm', phoneLimit, requireUser, async (req, res, next) => {
  try {
    const phone = await verifiedPhone(req.body.idToken);
    if (col('users').some((u) => u.id !== req.user.id && u.phoneVerified === phone)) return res.status(409).json({ error: 'This number is already confirmed on another account.' });
    res.json({ user: publicUser(update('users', req.user.id, { phone, phoneVerified: phone })) });
  } catch (e) { e.status ? res.status(e.status).json({ error: e.message }) : next(e); }
});

export default r;
