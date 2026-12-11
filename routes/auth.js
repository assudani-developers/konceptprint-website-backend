import crypto from 'crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { col, insert, update, findById, code, getSettings } from '../lib/db.js';
import { signToken, requireUser, publicUser, revokeRequestToken } from '../lib/auth.js';
import { sendMail } from '../lib/mailer.js';
import { rateLimit } from '../lib/rateLimit.js';

const r = Router();
const clean = (s) => (typeof s === 'string' ? s.trim() : '');
const limiter = rateLimit({ tier: 'auth', windowMs: 15 * 60e3, max: 25, banAfterHits: 55, banSeconds: 900 });

const findLogin = (id) => {
  const v = clean(id).toLowerCase();
  return col('users').find((u) => u.email === v || (u.loginId && u.loginId.toLowerCase() === v));
};

r.post('/register', limiter, (req, res) => {
  const name = clean(req.body.name);
  const email = clean(req.body.email).toLowerCase();
  const phone = clean(req.body.phone);
  const password = req.body.password || '';
  // Reseller accounts are created by the admin only.
  const accountType = req.body.accountType === 'business' ? 'business' : 'personal';
  if (accountType === 'business' && getSettings().businessEnabled === false) {
    return res.status(403).json({ error: 'Business account registration is currently paused.' });
  }
  if (!name || !email || password.length < 6) return res.status(400).json({ error: 'Name, email and a 6+ character password are required.' });
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
  if (phone && !/^[+\d\s-]{10,15}$/.test(phone)) return res.status(400).json({ error: 'Please enter a valid phone number.' });
  if (findLogin(email)) return res.status(409).json({ error: 'An account with this email already exists. Try logging in.' });
  const company = clean(req.body.company);
  if (accountType === 'business' && !company) return res.status(400).json({ error: 'Company name is required for business accounts.' });
  const user = insert('users', {
    name, email, phone, accountType,
    company: accountType === 'business' ? company : '',
    gstin: accountType === 'business' ? clean(req.body.gstin).toUpperCase() : '',
    addresses: [], wishlist: [], tags: [], active: true,
    passwordHash: bcrypt.hashSync(password, 10),
  });
  if (accountType === 'business') {
    insert('leads', { name, company, email, phone, source: 'Business signup', stage: 'new', value: 0, userId: user.id, tags: [] });
  }
  res.json({ token: signToken({ sub: user.id, role: 'customer' }), user: publicUser(user) });
});

r.post('/login', limiter, (req, res) => {
  const user = findLogin(req.body.email || req.body.loginId);
  if (!user || !bcrypt.compareSync(req.body.password || '', user.passwordHash)) return res.status(401).json({ error: 'Incorrect email / login ID or password.' });
  if (user.active === false) return res.status(403).json({ error: 'This account is disabled. Please contact us.' });
  if (user.accountType === 'reseller' && getSettings().resellerEnabled === false) {
    return res.status(403).json({ error: 'Reseller portal access is currently paused by the store admin.' });
  }
  update('users', user.id, { lastLoginAt: new Date().toISOString() });
  res.json({ token: signToken({ sub: user.id, role: 'customer' }), user: publicUser(user) });
});

// Forgot password: emails a 6-digit code valid for 15 minutes.
r.post('/forgot', limiter, async (req, res) => {
  const user = findLogin(req.body.email);
  if (user) {
    const otp = String(crypto.randomInt(100000, 1000000));
    const list = col('resets');
    for (let i = list.length - 1; i >= 0; i--) if (list[i].userId === user.id) list.splice(i, 1);
    insert('resets', { userId: user.id, otpHash: bcrypt.hashSync(otp, 8), expires: Date.now() + 15 * 60e3, tries: 0 });
    await sendMail({ to: user.email, subject: 'Your Koncept Print password reset code', text: `Your code is ${otp}. It expires in 15 minutes.` });
  }
  // Same reply either way, so emails can't be probed.
  res.json({ ok: true, message: 'If an account exists, a 6-digit code has been sent to its email.' });
});

r.post('/reset', limiter, (req, res) => {
  const user = findLogin(req.body.email);
  const rec = user && col('resets').find((x) => x.userId === user.id);
  if (!rec || rec.expires < Date.now() || rec.tries >= 5) return res.status(400).json({ error: 'This code has expired. Request a new one.' });
  rec.tries++;
  if (!bcrypt.compareSync(String(req.body.otp || ''), rec.otpHash)) return res.status(400).json({ error: 'Incorrect code.' });
  if ((req.body.password || '').length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  update('users', user.id, { passwordHash: bcrypt.hashSync(req.body.password, 10) });
  col('resets').splice(col('resets').indexOf(rec), 1);
  res.json({ token: signToken({ sub: user.id, role: 'customer' }), user: publicUser(findById('users', user.id)) });
});

r.get('/me', requireUser, (req, res) => res.json({ user: publicUser(req.user) }));

r.post('/logout', async (req, res) => {
  await revokeRequestToken(req);
  res.json({ ok: true });
});

r.put('/me', requireUser, (req, res) => {
  const patch = {};
  for (const k of ['name', 'phone', 'company', 'gstin']) if (k in req.body) patch[k] = clean(req.body[k]);
  if (patch.gstin) patch.gstin = patch.gstin.toUpperCase();
  // Customers may switch between personal and business, never to/from reseller.
  if (req.user.accountType !== 'reseller' && ['business', 'personal'].includes(req.body.accountType)) {
    if (req.body.accountType === 'business' && !(patch.company || req.user.company)) return res.status(400).json({ error: 'Add your company name first.' });
    patch.accountType = req.body.accountType;
  }
  if (Array.isArray(req.body.addresses)) {
    patch.addresses = req.body.addresses.slice(0, 10).map((a) => ({
      id: a.id || code('AD'), label: clean(a.label) || 'Address', name: clean(a.name), phone: clean(a.phone), email: clean(a.email),
      line1: clean(a.line1), line2: clean(a.line2), city: clean(a.city), state: clean(a.state), pincode: clean(a.pincode),
    }));
  }
  res.json({ user: publicUser(update('users', req.user.id, patch)) });
});

r.put('/password', requireUser, (req, res) => {
  if (!bcrypt.compareSync(req.body.current || '', req.user.passwordHash)) return res.status(400).json({ error: 'Current password is wrong.' });
  if ((req.body.next || '').length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  update('users', req.user.id, { passwordHash: bcrypt.hashSync(req.body.next, 10) });
  res.json({ ok: true });
});

// Wishlist
r.get('/wishlist', requireUser, (req, res) => res.json(req.user.wishlist || []));
r.post('/wishlist/:productId', requireUser, (req, res) => {
  const list = new Set(req.user.wishlist || []);
  list.has(req.params.productId) ? list.delete(req.params.productId) : list.add(req.params.productId);
  update('users', req.user.id, { wishlist: [...list] });
  res.json([...list]);
});

export default r;
