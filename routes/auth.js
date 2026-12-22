import crypto from 'crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { col, insert, update, remove, findById, code, getSettings } from '../lib/db.js';
import { emailProven, signToken, requireUser, publicUser, revokeRequestToken } from '../lib/auth.js';
import { sendMail } from '../lib/mailer.js';
import { renderOtpEmail } from '../lib/emailTemplates.js';
import { rateLimit } from '../lib/rateLimit.js';

const r = Router();
const clean = (s) => (typeof s === 'string' ? s.trim() : '');
const limiter = rateLimit({ tier: 'auth', windowMs: 15 * 60e3, max: 25, banAfterHits: 55, banSeconds: 900 });
const otpLimiter = rateLimit({ tier: 'otp', windowMs: 15 * 60e3, max: 30, banAfterHits: 60, banSeconds: 900 });

const hashOtp = (otp) => crypto.createHash('sha256').update(String(otp)).digest('hex');
const otpEqual = (a, b) => {
  const x = Buffer.from(String(a || ''), 'hex');
  const y = Buffer.from(String(b || ''), 'hex');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
};

export const findLogin = (id) => {
  const v = clean(id).toLowerCase();
  return col('users').find((u) => u.email === v || (u.loginId && u.loginId.toLowerCase() === v));
};

const normDeviceId = (raw) => {
  const s = clean(raw).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return s.length >= 8 ? s : '';
};

export const reqDeviceId = (req) => normDeviceId(req.body?.deviceId || req.query?.deviceId || req.headers['x-device-id'] || '');

const mergeUniqueBy = (lists, keyFn, max = 25) => {
  const map = new Map();
  for (const arr of lists) {
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (item == null) continue;
      const k = keyFn(item);
      if (k && !map.has(k)) map.set(k, item);
      if (map.size >= max) break;
    }
    if (map.size >= max) break;
  }
  return [...map.values()].slice(0, max);
};

export function mergeDeviceIntoUser(userId, deviceId, extra = {}) {
  const user = findById('users', userId);
  if (!user) return null;
  const dev = deviceId ? col('deviceStates').find((x) => x.deviceId === deviceId) : null;
  const wishlist = mergeUniqueBy([user.wishlist, extra.wishlist, dev?.wishlist], (x) => String(x), 200);
  const savedLater = mergeUniqueBy([extra.savedLater, dev?.savedLater, user.savedLater], (x) => `${x.productId || ''}:${x.mode || 'print'}:${JSON.stringify(x.selections || {})}`, 25);
  const recent = mergeUniqueBy([extra.recent, dev?.recent, user.recent], (x) => (typeof x === 'string' ? x : x.id || x.slug), 20);
  const drafts = {};
  const srcDrafts = { ...(user.drafts || {}), ...(dev?.drafts || {}), ...(extra.drafts && typeof extra.drafts === 'object' ? extra.drafts : {}) };
  for (const [k, v] of Object.entries(srcDrafts).slice(0, 20)) {
    if (v && typeof v === 'object') drafts[String(k).slice(0, 64)] = v;
  }
  const activityLog = [
    ...(Array.isArray(extra.activityLog) ? extra.activityLog : []),
    ...(Array.isArray(dev?.activityLog) ? dev.activityLog : []),
    ...(Array.isArray(user.activityLog) ? user.activityLog : []),
  ].slice(0, 40);

  const updated = update('users', user.id, {
    wishlist,
    savedLater,
    recent,
    drafts,
    activityLog,
    ...(deviceId ? { lastDeviceId: deviceId } : {}),
  });
  if (dev) {
    update('deviceStates', dev.id, { userId: user.id, syncedAt: new Date().toISOString() });
  }
  return updated;
}

function pruneExpiredOtps() {
  const now = Date.now();
  for (const row of [...col('resets')]) {
    if ((row.expiresAt && row.expiresAt < now) || (row.expires && row.expires < now)) {
      remove('resets', row.id);
    }
  }
}

export function consumeCheckoutVerification(email, verificationToken) {
  const targetEmail = clean(email).toLowerCase();
  const tok = clean(verificationToken);
  if (!targetEmail || !tok) return { ok: false, error: 'Please verify your email with the 6-digit OTP before placing your order.' };
  pruneExpiredOtps();
  const rec = col('resets').find(
    (x) => x.kind === 'email-otp' && x.purpose === 'checkout' && x.email === targetEmail && x.verified === true && x.verificationToken === tok
  );
  if (!rec || (rec.expiresAt && rec.expiresAt < Date.now())) {
    if (rec) remove('resets', rec.id);
    return { ok: false, error: 'Email verification expired. Please request a fresh OTP.' };
  }
  remove('resets', rec.id);
  return { ok: true };
}

r.post('/email-otp/send', otpLimiter, async (req, res) => {
  const email = clean(req.body.email).toLowerCase();
  const purpose = ['login', 'register', 'checkout', 'verify_email'].includes(req.body.purpose) ? req.body.purpose : 'login';
  if (!/^\S+@\S+\.\S+$/.test(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  const existing = findLogin(email);
  if (purpose === 'login' || purpose === 'verify_email') {
    if (!existing) return res.status(404).json({ error: 'No account found for this email. Please sign up first.' });
    if (existing.active === false) return res.status(403).json({ error: 'This account is disabled. Please contact us.' });
    if (existing.accountType === 'reseller' && getSettings().resellerEnabled === false) {
      return res.status(403).json({ error: 'Reseller portal access is currently paused.' });
    }
  }
  if (purpose === 'register' && existing) {
    return res.status(409).json({ error: 'An account with this email already exists. Try logging in instead.' });
  }

  pruneExpiredOtps();
  for (const row of [...col('resets')]) {
    if (row.kind === 'email-otp' && row.email === email && row.purpose === purpose) {
      remove('resets', row.id);
    }
  }

  const otp = String(crypto.randomInt(100000, 1000000));
  insert('resets', {
    kind: 'email-otp',
    purpose,
    email,
    otpHash: hashOtp(otp),
    expiresAt: Date.now() + 10 * 60e3,
    tries: 0,
    verified: false,
    verificationToken: null,
  });

  const actionLabel = purpose === 'checkout' ? 'order verification' : purpose === 'register' ? 'account sign up' : purpose === 'verify_email' ? 'email verification' : 'sign in';
  const mailRes = await sendMail({
    to: email,
    subject: `Koncept Print verification code: ${otp}`,
    text: `Use code ${otp} to complete your ${actionLabel}.\n\nThis code is valid for 10 minutes. Never share it with anyone.`,
    html: renderOtpEmail({ purpose, otp, expiresMinutes: 10 }),
  });

  res.json({
    ok: true,
    email,
    purpose,
    existingUser: Boolean(existing),
    mailSent: !!mailRes.sent,
    mailError: mailRes.sent ? '' : (mailRes.error || 'Could not deliver email right now.'),
    ...(process.env.NODE_ENV === 'test' ? { testOtp: otp } : {}),
  });
});

r.post('/email-otp/verify', otpLimiter, (req, res) => {
  const email = clean(req.body.email).toLowerCase();
  const otp = clean(req.body.otp || req.body.code).replace(/\s+/g, '');
  const purpose = ['login', 'register', 'checkout', 'verify_email'].includes(req.body.purpose) ? req.body.purpose : 'login';

  if (!/^\S+@\S+\.\S+$/.test(email) || !/^\d{6}$/.test(otp)) {
    return res.status(400).json({ error: 'Enter a valid email and 6-digit OTP code.' });
  }

  pruneExpiredOtps();
  const rec = col('resets').find((x) => x.kind === 'email-otp' && x.email === email && x.purpose === purpose);
  if (!rec || rec.expiresAt < Date.now()) {
    if (rec) remove('resets', rec.id);
    return res.status(400).json({ error: 'OTP expired or not requested. Request a new code.' });
  }
  if ((rec.tries || 0) >= 5) {
    remove('resets', rec.id);
    return res.status(400).json({ error: 'Too many wrong attempts. Request a new code.' });
  }

  if (!otpEqual(hashOtp(otp), rec.otpHash)) {
    update('resets', rec.id, { tries: (rec.tries || 0) + 1 });
    return res.status(400).json({ error: 'Incorrect OTP code.' });
  }

  if (purpose === 'login') {
    const user = findLogin(email);
    if (!user) return res.status(404).json({ error: 'Account not found.' });
    if (user.active === false) return res.status(403).json({ error: 'This account is disabled.' });
    remove('resets', rec.id);
    update('users', user.id, { lastLoginAt: new Date().toISOString(), ...emailProven(user, req) });
    const updated = mergeDeviceIntoUser(user.id, reqDeviceId(req), req.body?.deviceState) || findById('users', user.id);
    return res.json({ ok: true, token: signToken({ sub: updated.id, role: 'customer' }), user: publicUser(updated) });
  }

  if (purpose === 'register') {
    if (findLogin(email)) {
      remove('resets', rec.id);
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }
    const name = clean(req.body.name);
    const phone = clean(req.body.phone);
    const password = req.body.password || '';
    const accountType = req.body.accountType === 'business' ? 'business' : 'personal';
    if (accountType === 'business' && getSettings().businessEnabled === false) {
      return res.status(403).json({ error: 'Business account registration is currently paused.' });
    }
    if (!name || password.length < 6) {
      return res.status(400).json({ error: 'Name and a password of at least 6 characters are required.' });
    }
    if (phone && !/^[+\d\s-]{10,15}$/.test(phone)) {
      return res.status(400).json({ error: 'Please enter a valid phone number.' });
    }
    const company = clean(req.body.company);
    if (accountType === 'business' && !company) {
      return res.status(400).json({ error: 'Company name is required for business accounts.' });
    }
    remove('resets', rec.id);
    const user = insert('users', {
      name,
      email,
      phone,
      accountType,
      emailVerified: true,
      company: accountType === 'business' ? company : '',
      gstin: accountType === 'business' ? clean(req.body.gstin).toUpperCase() : '',
      addresses: [],
      wishlist: [],
      tags: [],
      active: true,
      passwordHash: bcrypt.hashSync(password, 10),
    });
    if (accountType === 'business') {
      insert('leads', { name, company, email, phone, source: 'Business signup', stage: 'new', value: 0, userId: user.id, tags: [] });
    }
    const mergedUser = mergeDeviceIntoUser(user.id, reqDeviceId(req), req.body?.deviceState) || user;
    return res.json({ ok: true, token: signToken({ sub: mergedUser.id, role: 'customer' }), user: publicUser(mergedUser) });
  }

  if (purpose === 'verify_email') {
    const user = findLogin(email);
    if (!user) return res.status(404).json({ error: 'Account not found.' });
    remove('resets', rec.id);
    const updated = update('users', user.id, { ...emailProven(user, req), emailVerifiedAt: new Date().toISOString() });
    return res.json({ ok: true, verified: true, user: publicUser(updated) });
  }

  // Checkout verification: issue a short-lived token tied to this email
  const verificationToken = crypto.randomBytes(20).toString('hex');
  update('resets', rec.id, {
    verified: true,
    verificationToken,
    expiresAt: Date.now() + 20 * 60e3,
  });
  return res.json({
    ok: true,
    verified: true,
    email,
    verificationToken,
    existingUser: Boolean(findLogin(email)),
  });
});

r.post('/register', limiter, (req, res) => {
  const name = clean(req.body.name);
  const email = clean(req.body.email).toLowerCase();
  const phone = clean(req.body.phone);
  const password = req.body.password || '';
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
    emailVerified: false,
    passwordHash: bcrypt.hashSync(password, 10),
  });
  if (accountType === 'business') {
    insert('leads', { name, company, email, phone, source: 'Business signup', stage: 'new', value: 0, userId: user.id, tags: [] });
  }
  const mergedUser = mergeDeviceIntoUser(user.id, reqDeviceId(req), req.body?.deviceState) || user;
  res.json({ token: signToken({ sub: mergedUser.id, role: 'customer' }), user: publicUser(mergedUser) });
});

r.post('/login', limiter, (req, res) => {
  const user = findLogin(req.body.email || req.body.loginId);
  if (!user || !user.passwordHash || !bcrypt.compareSync(req.body.password || '', user.passwordHash)) {
    return res.status(401).json({ error: 'Incorrect email / login ID or password.' });
  }
  if (user.active === false) return res.status(403).json({ error: 'This account is disabled. Please contact us.' });
  if (user.accountType === 'reseller' && getSettings().resellerEnabled === false) {
    return res.status(403).json({ error: 'Reseller portal access is currently paused by the store admin.' });
  }
  update('users', user.id, { lastLoginAt: new Date().toISOString() });
  const mergedUser = mergeDeviceIntoUser(user.id, reqDeviceId(req), req.body?.deviceState) || findById('users', user.id);
  res.json({ token: signToken({ sub: mergedUser.id, role: 'customer' }), user: publicUser(mergedUser) });
});

// Forgot password: emails a 6-digit code valid for 15 minutes.
r.post('/forgot', limiter, async (req, res) => {
  const email = clean(req.body.email).toLowerCase();
  const user = findLogin(email);
  let otp = null;
  let mailSent = false;
  if (user) {
    otp = String(crypto.randomInt(100000, 1000000));
    for (const row of [...col('resets')]) {
      if (row.kind === 'forgot' && row.userId === user.id) remove('resets', row.id);
    }
    insert('resets', {
      kind: 'forgot',
      userId: user.id,
      otpHash: hashOtp(otp),
      expiresAt: Date.now() + 15 * 60e3,
      tries: 0,
    });
    const m = await sendMail({
      to: user.email,
      subject: `Koncept Print password reset code: ${otp}`,
      text: `Your password reset code is ${otp}. It expires in 15 minutes.`,
      html: renderOtpEmail({ purpose: 'forgot', otp, expiresMinutes: 15 }),
    });
    mailSent = !!m.sent;
  }
  // Same reply either way, so emails can't be probed in production.
  res.json({
    ok: true,
    mailSent,
    message: 'If an account exists, a 6-digit code has been sent to its email.',
    ...(process.env.NODE_ENV === 'test' && otp ? { testOtp: otp } : {}),
  });
});

r.post('/reset', limiter, (req, res) => {
  const user = findLogin(req.body.email);
  const otp = clean(req.body.otp || req.body.code).replace(/\s+/g, '');
  const rec = user && col('resets').find((x) => (x.kind === 'forgot' || !x.kind) && x.userId === user.id);
  const exp = rec?.expiresAt || rec?.expires || 0;
  if (!rec || exp < Date.now() || (rec.tries || 0) >= 5) {
    if (rec) remove('resets', rec.id);
    return res.status(400).json({ error: 'This code has expired. Request a new one.' });
  }
  const ok = rec.otpHash?.length === 64
    ? otpEqual(hashOtp(otp), rec.otpHash)
    : bcrypt.compareSync(otp, rec.otpHash);
  if (!ok) {
    update('resets', rec.id, { tries: (rec.tries || 0) + 1 });
    return res.status(400).json({ error: 'Incorrect code.' });
  }
  if ((req.body.password || '').length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  }
  update('users', user.id, { passwordHash: bcrypt.hashSync(req.body.password, 10), ...emailProven(user, req) });
  remove('resets', rec.id);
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
  // A new number has not been checked by OTP yet.
  if ('phone' in patch && req.user.phoneVerified && patch.phone.replace(/\D/g, '').slice(-10) !== req.user.phoneVerified.slice(-10)) patch.phoneVerified = '';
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
  if (req.user.passwordHash && !bcrypt.compareSync(req.body.current || '', req.user.passwordHash)) {
    return res.status(400).json({ error: 'Current password is wrong.' });
  }
  const nextPw = req.body.next || req.body.password || '';
  if (nextPw.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  const updated = update('users', req.user.id, { passwordHash: bcrypt.hashSync(nextPw, 10) });
  // Other devices are logged out by the new password; this one gets a fresh login.
  res.json({ ok: true, user: publicUser(updated), token: signToken({ sub: updated.id, role: 'customer' }) });
});

// Wishlist
r.get('/wishlist', requireUser, (req, res) => res.json(req.user.wishlist || []));
r.post('/wishlist/:productId', requireUser, (req, res) => {
  const list = new Set(req.user.wishlist || []);
  list.has(req.params.productId) ? list.delete(req.params.productId) : list.add(req.params.productId);
  update('users', req.user.id, { wishlist: [...list] });
  res.json([...list]);
});

// Device-level persistent state for guests + automatic merge on login/signup
const deviceLimiter = rateLimit({ tier: 'device-state', windowMs: 60e3, max: 120, banAfterHits: 360, banSeconds: 300 });

r.get('/device-state', deviceLimiter, (req, res) => {
  const deviceId = reqDeviceId(req);
  if (!deviceId) return res.status(400).json({ error: 'Valid deviceId required.' });
  const dev = col('deviceStates').find((x) => x.deviceId === deviceId);
  if (!dev) {
    return res.json({ deviceId, wishlist: [], savedLater: [], recent: [], drafts: {}, activityLog: [] });
  }
  res.json({
    deviceId: dev.deviceId,
    wishlist: dev.wishlist || [],
    savedLater: dev.savedLater || [],
    recent: dev.recent || [],
    drafts: dev.drafts || {},
    activityLog: dev.activityLog || [],
    updatedAt: dev.updatedAt,
  });
});

r.put('/device-state', deviceLimiter, (req, res) => {
  const deviceId = reqDeviceId(req);
  if (!deviceId) return res.status(400).json({ error: 'Valid deviceId required.' });
  const existing = col('deviceStates').find((x) => x.deviceId === deviceId);
  const patch = {};
  if (Array.isArray(req.body.wishlist)) patch.wishlist = [...new Set(req.body.wishlist.map((x) => String(x).slice(0, 64)))].slice(0, 200);
  if (Array.isArray(req.body.savedLater)) patch.savedLater = req.body.savedLater.slice(0, 25);
  if (Array.isArray(req.body.recent)) patch.recent = req.body.recent.slice(0, 20);
  if (req.body.drafts && typeof req.body.drafts === 'object') {
    const nextDrafts = { ...(existing?.drafts || {}) };
    for (const [k, v] of Object.entries(req.body.drafts).slice(0, 20)) {
      if (v && typeof v === 'object') nextDrafts[String(k).slice(0, 64)] = v;
    }
    patch.drafts = nextDrafts;
  }
  if (req.body.activity && typeof req.body.activity === 'object') {
    const entry = {
      type: clean(req.body.activity.type || 'visit').slice(0, 40),
      path: clean(req.body.activity.path || '').slice(0, 160),
      productId: clean(req.body.activity.productId || '').slice(0, 64),
      at: new Date().toISOString(),
    };
    patch.activityLog = [entry, ...(existing?.activityLog || [])].slice(0, 40);
  }

  let saved;
  if (existing) {
    saved = update('deviceStates', existing.id, patch);
  } else {
    const all = col('deviceStates');
    if (all.length > 2000) {
      const oldest = [...all].sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || ''))).slice(0, 100);
      for (const old of oldest) remove('deviceStates', old.id);
    }
    saved = insert('deviceStates', {
      deviceId,
      wishlist: [],
      savedLater: [],
      recent: [],
      drafts: {},
      activityLog: [],
      ...patch,
    });
  }
  res.json({ ok: true, deviceId: saved.deviceId, updatedAt: saved.updatedAt });
});

r.post('/device-sync', requireUser, (req, res) => {
  const deviceId = reqDeviceId(req);
  const updated = mergeDeviceIntoUser(req.user.id, deviceId, req.body || {}) || req.user;
  res.json({ ok: true, user: publicUser(updated) });
});

r.get('/export-data', requireUser, (req, res) => {
  const userEmail = String(req.user.email || '').toLowerCase();
  const myOrders = col('orders')
    .filter((o) => o.userId === req.user.id || (o.address?.email && String(o.address.email).toLowerCase() === userEmail))
    .map((o) => ({
      number: o.number,
      invoiceNo: o.invoiceNo,
      status: o.status,
      total: o.total,
      paymentStatus: o.paymentStatus,
      createdAt: o.createdAt,
      items: o.items,
    }));
  res.json({
    exportedAt: new Date().toISOString(),
    profile: publicUser(req.user),
    orders: myOrders,
  });
});

r.post('/delete-account', requireUser, async (req, res) => {
  const u = req.user;
  if (u.passwordHash) {
    const pw = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!pw || !bcrypt.compareSync(pw, u.passwordHash)) {
      return res.status(401).json({ error: 'Enter your current password to confirm account deletion.' });
    }
  } else {
    const confirmEmail = clean(req.body?.confirmEmail).toLowerCase();
    if (!confirmEmail || confirmEmail !== String(u.email || '').toLowerCase()) {
      return res.status(400).json({ error: 'Type your account email address to confirm account deletion.' });
    }
  }
  const archivedAt = new Date().toISOString();
  update('users', u.id, {
    name: 'Deleted User',
    email: `deleted-${u.id}@deleted.invalid`,
    loginId: '',
    phone: '',
    phoneVerified: '',
    company: '',
    gstin: '',
    addresses: [],
    wishlist: [],
    wishLists: [],
    wishlistShare: '',
    savedLater: [],
    recent: [],
    drafts: {},
    activityLog: [],
    active: false,
    deletedAt: archivedAt,
  });
  for (const rRow of [...col('resets')]) {
    if (rRow.userId === u.id || String(rRow.email || '').toLowerCase() === String(u.email || '').toLowerCase()) {
      remove('resets', rRow.id);
    }
  }
  await revokeRequestToken(req);
  res.json({ ok: true, deleted: true, deletedAt: archivedAt });
});

export default r;
