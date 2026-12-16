import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'zlib';
import { fileURLToPath } from 'node:url';

const WEBSITE_BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_PORT = 5071;
const WEB_BASE = `http://127.0.0.1:${WEB_PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(url) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return r.json();
    } catch {}
    await wait(200);
  }
  throw new Error(`Health timeout for ${url}`);
}

// This suite TRUNCATES and reseeds the database. It only runs against a local database,
// never a hosted one (for example Supabase in .env): set TEST_DATABASE_URL to override on purpose.
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const DB_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/';
const DB_IS_LOCAL = /@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(DB_URL.replace(/^[a-z]+:\/\/[^@]*@/, '//'));
const SKIP_REASON = DB_IS_LOCAL || process.env.TEST_DATABASE_URL ? false : 'DATABASE_URL is not a local database; refusing to wipe it (set TEST_DATABASE_URL to a throwaway DB)';

test('Koncept Website Backend E2E, RBAC, Concurrency, Security & Stress Suite', { skip: SKIP_REASON }, async (t) => {
  const backupDir = path.join(WEBSITE_BACKEND_DIR, 'backups', 'ci-test-run');
  const testRunId = Date.now();
  const commonEnv = {
    ...process.env,
    NODE_ENV: 'test',
    JWT_SECRET: 'e2e-dictator-test-secret-key',
    CORS_ORIGINS: 'http://localhost:3000,http://localhost:3001',
    BACKUP_DIR: backupDir,
    BYPASS_RATE_LIMIT: '0',
  };

  const { loadDb, resetWithSeed, close } = await import('../lib/db.js');
  const { buildSeed } = await import('../data/seed.js');
  const { closeRedis } = await import('../lib/infra/redisClient.js');
  try {
    await loadDb();
    await resetWithSeed(buildSeed());
  } finally {
    await close().catch(() => {});
    await closeRedis().catch(() => {});
  }

  const webProc = spawn(process.execPath, ['server.js'], {
    cwd: WEBSITE_BACKEND_DIR,
    env: { ...commonEnv, PORT: String(WEB_PORT), REDIS_PREFIX: `kp:test:${testRunId}:web:` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    webProc.kill('SIGKILL');
    await wait(250);
    fs.rmSync(backupDir, { recursive: true, force: true });
  });

  const wHealth = await waitHealth(`${WEB_BASE}/api/health`);
  assert.equal(wHealth.ok, true);
  assert.equal(wHealth.postgres, true);

  let ownerToken = '';
  let adminHeader = {};

  await t.test('1. CORS allowlist & Helmet security headers', async () => {
    const allowed = await fetch(`${WEB_BASE}/api/settings`, { headers: { Origin: 'http://localhost:3001' } });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:3001');
    assert.equal(allowed.headers.get('x-content-type-options'), 'nosniff');

    const blocked = await fetch(`${WEB_BASE}/api/settings`, { headers: { Origin: 'https://evil-attacker.example' } });
    assert.equal(blocked.headers.get('access-control-allow-origin'), null);

    const imgRes = await fetch(`${WEB_BASE}/uploads/stock/p-tshirt.webp`);
    assert.equal(imgRes.status, 200);
  });

  await t.test('2. Owner login, RBAC roles table, and permission barriers', async () => {
    const loginRes = await fetch(`${WEB_BASE}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@konceptprint.in', password: 'Admin@123' }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    ownerToken = loginJson.token;
    assert.ok(ownerToken);
    assert.ok(loginJson.admin.permissions.includes('manage_staff'));
    adminHeader = { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' };

    const rolesRes = await fetch(`${WEB_BASE}/api/admin/roles`, { headers: adminHeader });
    assert.equal(rolesRes.status, 200);
    const rolesData = await rolesRes.json();
    assert.equal(rolesData.roles.length, 6);

    const staffEmail = `sales.${Date.now()}@konceptprint.in`;
    const createdStaff = await fetch(`${WEB_BASE}/api/admin/staff`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({ name: 'Sales Rep', email: staffEmail, role: 'sales', password: 'Password123' }),
    });
    assert.equal(createdStaff.status, 200);

    const salesLogin = await (await fetch(`${WEB_BASE}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: staffEmail, password: 'Password123' }),
    })).json();
    const salesHeaders = { Authorization: `Bearer ${salesLogin.token}`, 'Content-Type': 'application/json' };

    assert.equal((await fetch(`${WEB_BASE}/api/admin/staff`, { headers: salesHeaders })).status, 403);
    assert.equal((await fetch(`${WEB_BASE}/api/admin/backup`, { method: 'POST', headers: salesHeaders })).status, 403);
    assert.equal((await fetch(`${WEB_BASE}/api/admin/settings`, { method: 'PUT', headers: salesHeaders, body: '{}' })).status, 403);

    const logoutRes = await fetch(`${WEB_BASE}/api/admin/logout`, { method: 'POST', headers: salesHeaders });
    assert.equal(logoutRes.status, 200);
    assert.equal((await fetch(`${WEB_BASE}/api/admin/me`, { headers: salesHeaders })).status, 401);
  });

  await t.test('3. Dictator bad-input validation, SQLi, XSS & prototype pollution', async () => {
    const badOrders = [
      { address: { name: 'A', phone: '123', email: 'bad', line1: 'x', city: 'y', state: 'Rajasthan', pincode: '123' }, items: [] },
      { address: { name: '<script>alert(1)</script>', phone: '9876543210', email: 'u@example.com', line1: 'Road', city: 'Jaipur', state: 'Rajasthan', pincode: '302001' }, items: [{ productId: 'p-std-cards', qty: -5 }] },
      { address: { name: 'U', phone: '9876543210', email: 'u@example.com', line1: 'Road', city: 'Jaipur', state: 'Rajasthan', pincode: '302001' }, items: [{ productId: 'p-std-cards', qty: 99999999 }] },
      { __proto__: { admin: true }, address: { name: 'U', phone: '9876543210', email: "'; DROP TABLE orders; --", line1: 'Road', city: 'Jaipur', state: 'Rajasthan', pincode: '302001' }, items: [{ productId: 'p-std-cards', qty: 100 }] },
    ];
    for (const payload of badOrders) {
      const r = await fetch(`${WEB_BASE}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.ok(r.status >= 400 && r.status < 500, `Expected 4xx for malformed order, got ${r.status}`);
    }
    assert.equal(({}).admin, undefined);
  });

  await t.test('4. Concurrency storm: Idempotency-Key + SELECT FOR UPDATE row locks prevent oversell', async () => {
    const adjRes = await fetch(`${WEB_BASE}/api/admin/inventory/p-tshirt/adjust`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({ mode: 'set', qty: 100, reason: 'Concurrency test stock reset' }),
    });
    assert.equal(adjRes.status, 200);

    const basePayload = {
      address: { name: 'Bulk Buyer', phone: '9876500001', email: 'buyer@company.in', line1: 'Plot 9', city: 'Jodhpur', state: 'Rajasthan', pincode: '342001' },
      paymentMethod: 'cod',
      items: [{ productId: 'p-tshirt', qty: 10, selections: { Colour: 'White', 'Print area': 'Front only' } }],
    };

    const idemKey = `idem-storm-${Date.now()}`;
    const sameKeyReqs = Array.from({ length: 20 }, () =>
      fetch(`${WEB_BASE}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey },
        body: JSON.stringify(basePayload),
      }).then((r) => r.json())
    );
    const idemResults = await Promise.all(sameKeyReqs);
    assert.ok(idemResults[0]?.order, `First order failed: ${JSON.stringify(idemResults[0])}`);
    const uniqueOrderIds = new Set(idemResults.map((x) => x.order?.id).filter(Boolean));
    assert.equal(uniqueOrderIds.size, 1);

    const raceReqs = Array.from({ length: 10 }, (_, idx) =>
      fetch(`${WEB_BASE}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `race-${Date.now()}-${idx}` },
        body: JSON.stringify({
          ...basePayload,
          items: [{ productId: 'p-tshirt', qty: 25, selections: { Colour: 'White', 'Print area': 'Front only' } }],
        }),
      }).then((r) => r.status)
    );
    const raceStatuses = await Promise.all(raceReqs);
    assert.equal(raceStatuses.filter((s) => s === 200).length, 3);
    assert.equal(raceStatuses.filter((s) => s === 400 || s === 409).length, 7);
  });

  await t.test('4b. Pre-order Email OTP, password setup, direct login, Profile Order History & Forgot Password OTP', async () => {
    const email = `buyer.otp.${testRunId}@example.com`;
    const checkoutPassword = 'Kp!Strong987';

    // 1. Pre-order OTP send + verify -> checkout creates account & directly signs user in
    const sendCheckout = await (await fetch(`${WEB_BASE}/api/auth/email-otp/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, purpose: 'checkout' }),
    })).json();
    assert.equal(sendCheckout.ok, true);
    assert.match(String(sendCheckout.testOtp || ''), /^\d{6}$/);

    const verifyCheckout = await (await fetch(`${WEB_BASE}/api/auth/email-otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, otp: sendCheckout.testOtp, purpose: 'checkout' }),
    })).json();
    assert.equal(verifyCheckout.verified, true);
    assert.ok(verifyCheckout.verificationToken);

    // Must fail if verificationToken is missing when requireEmailOtp=true
    const unverifiedOrder = await fetch(`${WEB_BASE}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        address: { name: 'Kavita Sharma', phone: '9829011223', email, line1: 'MI Road 14', city: 'Jaipur', state: 'Rajasthan', pincode: '302001' },
        paymentMethod: 'cod',
        requireEmailOtp: true,
        items: [{ productId: 'p-std-cards', qty: 100 }],
      }),
    });
    assert.equal(unverifiedOrder.status, 400);

    // Verified checkout with generated/entered password -> returns order + JWT token + user
    const orderRes = await (await fetch(`${WEB_BASE}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `otp-ord-${testRunId}` },
      body: JSON.stringify({
        address: { name: 'Kavita Sharma', phone: '9829011223', email, line1: 'MI Road 14', city: 'Jaipur', state: 'Rajasthan', pincode: '302001' },
        paymentMethod: 'cod',
        verificationToken: verifyCheckout.verificationToken,
        checkoutPassword,
        requireEmailOtp: true,
        items: [{ productId: 'p-std-cards', qty: 100 }],
      }),
    })).json();
    assert.ok(orderRes.order?.id);
    assert.ok(orderRes.token, 'auto-logs in user after verified checkout');
    assert.equal(orderRes.user.email, email);
    assert.equal(orderRes.order.userId, orderRes.user.id);

    // 2. Profile Order History returns the newly placed order immediately
    const history = await (await fetch(`${WEB_BASE}/api/orders/mine`, {
      headers: { Authorization: `Bearer ${orderRes.token}` },
    })).json();
    assert.ok(history.some((o) => o.id === orderRes.order.id));

    // 2b. Verify-later checkout flow: places order without OTP, prevents auto-login into existing account
    const vlEmail = `later-${testRunId}@example.com`;
    const vlNewRes = await (await fetch(`${WEB_BASE}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `vl-new-${testRunId}` },
      body: JSON.stringify({
        address: { name: 'Rohan Mehta', phone: '9829099887', email: vlEmail, line1: 'Station Rd 9', city: 'Balotra', state: 'Rajasthan', pincode: '344022' },
        paymentMethod: 'cod',
        verifyLater: true,
        items: [{ productId: 'p-std-cards', qty: 100 }],
      }),
    })).json();
    assert.ok(vlNewRes.order?.id);
    assert.equal(vlNewRes.order.emailVerificationPending, true);
    assert.ok(vlNewRes.token, 'new verify-later user receives session token to track & verify later');
    assert.equal(vlNewRes.user?.emailVerified, false);

    // Existing email using verify-later MUST NOT receive an auth JWT (account takeover protection)
    const vlExistingRes = await (await fetch(`${WEB_BASE}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `vl-ext-${testRunId}` },
      body: JSON.stringify({
        address: { name: 'Kavita Sharma', phone: '9829011223', email, line1: 'MI Road 14', city: 'Jaipur', state: 'Rajasthan', pincode: '302001' },
        paymentMethod: 'cod',
        verifyLater: true,
        items: [{ productId: 'p-std-cards', qty: 100 }],
      }),
    })).json();
    assert.ok(vlExistingRes.order?.id);
    assert.equal(vlExistingRes.token, undefined, 'existing account must not auto-login via verifyLater');

    // User created with verifyLater can verify email later via verify_email OTP purpose
    const vlOtpSend = await (await fetch(`${WEB_BASE}/api/auth/email-otp/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: vlEmail, purpose: 'verify_email' }),
    })).json();
    assert.match(String(vlOtpSend.testOtp || ''), /^\d{6}$/);
    const vlOtpVerify = await (await fetch(`${WEB_BASE}/api/auth/email-otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: vlEmail, otp: vlOtpSend.testOtp, purpose: 'verify_email' }),
    })).json();
    assert.equal(vlOtpVerify.verified, true);
    assert.equal(vlOtpVerify.user?.emailVerified, true);

    // 3. User can sign in directly with Email OTP OR password
    const pwLogin = await (await fetch(`${WEB_BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: checkoutPassword }),
    })).json();
    assert.ok(pwLogin.token);

    const otpLoginSend = await (await fetch(`${WEB_BASE}/api/auth/email-otp/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, purpose: 'login' }),
    })).json();
    assert.match(String(otpLoginSend.testOtp || ''), /^\d{6}$/);
    const otpLoginVerify = await (await fetch(`${WEB_BASE}/api/auth/email-otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, otp: otpLoginSend.testOtp, purpose: 'login' }),
    })).json();
    assert.ok(otpLoginVerify.token);

    // 4. Forgot password via Email OTP + Reset + New password sign-in
    const forgotRes = await (await fetch(`${WEB_BASE}/api/auth/forgot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    })).json();
    assert.match(String(forgotRes.testOtp || ''), /^\d{6}$/);

    const resetRes = await (await fetch(`${WEB_BASE}/api/auth/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, otp: forgotRes.testOtp, password: 'NewPassword@99' }),
    })).json();
    assert.ok(resetRes.token);

    const newPwLogin = await fetch(`${WEB_BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'NewPassword@99' }),
    });
    assert.equal(newPwLogin.status, 200);

    // 5. Email OTP Sign-up creates verified user & logs directly in
    const regEmail = `signup.otp.${testRunId}@example.com`;
    const regSend = await (await fetch(`${WEB_BASE}/api/auth/email-otp/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: regEmail, purpose: 'register' }),
    })).json();
    assert.match(String(regSend.testOtp || ''), /^\d{6}$/);
    const regVerify = await (await fetch(`${WEB_BASE}/api/auth/email-otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: regEmail, otp: regSend.testOtp, purpose: 'register', name: 'Neha Jain', phone: '9829099887', password: 'Signup@123' }),
    })).json();
    assert.ok(regVerify.token);
    assert.equal(regVerify.user.email, regEmail);
  });

  await t.test('4c. Policy endpoints, DPDP data export, and account deletion', async () => {
    const idx = await (await fetch(`${WEB_BASE}/api/policies`)).json();
    assert.ok(idx.seller?.legalName);
    assert.ok(idx.policies.some((p) => p.slug === 'privacy-policy'));
    assert.ok(idx.policies.some((p) => p.slug === 'data-safety'));
    assert.ok(idx.policies.some((p) => p.slug === 'account-deletion'));

    const priv = await (await fetch(`${WEB_BASE}/api/policies/privacy`)).json();
    assert.equal(priv.slug, 'privacy-policy');
    assert.ok(priv.renderedBody.includes('Data we collect'));

    const delEmail = `dpdp-del-${Date.now()}@example.com`;
    const reg = await (await fetch(`${WEB_BASE}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'DPDP Test', email: delEmail, password: 'DpdpUser@123' }),
    })).json();
    assert.ok(reg.token);

    const exp = await (await fetch(`${WEB_BASE}/api/auth/export-data`, {
      headers: { Authorization: `Bearer ${reg.token}` },
    })).json();
    assert.equal(exp.profile.email, delEmail);

    const badDel = await fetch(`${WEB_BASE}/api/auth/delete-account`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.token}` },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(badDel.status, 401);

    const okDel = await (await fetch(`${WEB_BASE}/api/auth/delete-account`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.token}` },
      body: JSON.stringify({ password: 'DpdpUser@123' }),
    })).json();
    assert.equal(okDel.deleted, true);

    const afterMe = await fetch(`${WEB_BASE}/api/auth/me`, {
      headers: { Authorization: `Bearer ${reg.token}` },
    });
    assert.equal(afterMe.status, 401);
  });

  await t.test('5. Balanced rate limiting & gzip backup verification', async () => {
    const adminChecks = await Promise.all(
      Array.from({ length: 45 }, () => fetch(`${WEB_BASE}/api/admin/stats`, { headers: adminHeader }).then((r) => r.status))
    );
    assert.ok(adminChecks.every((s) => s === 200));

    let saw429 = false;
    for (let i = 0; i < 30; i++) {
      const r = await fetch(`${WEB_BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong' }),
      });
      if (r.status === 429) { saw429 = true; break; }
    }
    assert.equal(saw429, true);

    const bk = await (await fetch(`${WEB_BASE}/api/admin/backup`, { method: 'POST', headers: adminHeader })).json();
    assert.equal(bk.ok, true);
    const fullPath = path.join(backupDir, bk.file);
    assert.equal(fs.existsSync(fullPath), true);
    const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(fullPath)).toString('utf8'));
    assert.equal(parsed.service, 'website-backend');
    assert.ok(Array.isArray(parsed.data.categories) && parsed.data.categories.length >= 10);
  });

  await t.test('6. Admin granular channel & maintenance toggles enforcement', async () => {
    const toggle = async (patch) => {
      const r = await fetch(`${WEB_BASE}/api/admin/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...adminHeader },
        body: JSON.stringify(patch),
      });
      assert.equal(r.status, 200);
      return r.json();
    };

    try {
      await toggle({
        resellerEnabled: false,
        wholesaleEnabled: false,
        bulkQuotesEnabled: false,
        couponsEnabled: false,
        reviewsEnabled: false,
        maintenanceMode: true,
        maintenanceMessage: 'Scheduled press maintenance',
      });

      const pubSettings = await (await fetch(`${WEB_BASE}/api/settings`)).json();
      assert.equal(pubSettings.resellerEnabled, false);
      assert.equal(pubSettings.wholesaleEnabled, false);
      assert.equal(pubSettings.bulkQuotesEnabled, false);
      assert.equal(pubSettings.couponsEnabled, false);
      assert.equal(pubSettings.reviewsEnabled, false);
      assert.equal(pubSettings.maintenanceMode, true);

      const couponRes = await fetch(`${WEB_BASE}/api/coupons/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'KONCEPT10', items: [{ productId: 'p-mug', qty: 1 }] }),
      });
      assert.equal(couponRes.status, 403);

      const resellerApplyRes = await fetch(`${WEB_BASE}/api/contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agency', email: 'agency@example.com', kind: 'reseller', message: 'Apply' }),
      });
      assert.equal(resellerApplyRes.status, 403);

      const quoteRes = await fetch(`${WEB_BASE}/api/quotes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Bulk Lead', phone: '9876543210', email: 'bulk@example.com', qty: 100 }),
      });
      assert.equal(quoteRes.status, 403);

      const maintOrderRes = await fetch(`${WEB_BASE}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `maint-${Date.now()}` },
        body: JSON.stringify({
          items: [{ productId: 'p-mug', qty: 1, selections: {} }],
          address: { name: 'Maint User', phone: '9876543210', email: 'm@example.com', line1: 'Road 1', city: 'Jaipur', state: 'Rajasthan', pincode: '302001' },
          paymentMethod: 'cod',
        }),
      });
      assert.equal(maintOrderRes.status, 503);
    } finally {
      await toggle({
        retailEnabled: true,
        businessEnabled: true,
        resellerEnabled: true,
        wholesaleEnabled: true,
        bulkQuotesEnabled: true,
        reviewsEnabled: true,
        couponsEnabled: true,
        maintenanceMode: false,
        maintenanceMessage: '',
      });
    }
  });

  await t.test('7. Security hardening: WA CRM auth, Order IDOR viewToken, Upload magic bytes & Shipping PIN estimator', async () => {
    // 7a. WA CRM endpoints locked behind Admin RBAC
    assert.equal((await fetch(`${WEB_BASE}/api/wa/settings`)).status, 401);
    assert.equal((await fetch(`${WEB_BASE}/api/admin/wa/contacts`)).status, 401);
    const waAdminRes = await fetch(`${WEB_BASE}/api/admin/wa/settings`, { headers: adminHeader });
    assert.equal(waAdminRes.status, 200);
    const waCfg = await waAdminRes.json();
    assert.equal(waCfg.meta?.hasSecret, false);
    assert.equal(waAdminRes.headers.get('x-frame-options'), 'DENY');

    // 7b. Showcases index & create require admin
    assert.equal((await fetch(`${WEB_BASE}/api/showcases`)).status, 401);
    assert.equal(
      (await fetch(`${WEB_BASE}/api/showcases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Rogue', items: [] }),
      })).status,
      401
    );

    // 7c. Order IDOR protection via viewToken
    const createOrderRes = await fetch(`${WEB_BASE}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `idor-${Date.now()}` },
      body: JSON.stringify({
        items: [{ productId: 'p-mug', qty: 2, selections: {} }],
        address: { name: 'IDOR Check', phone: '9876543211', email: 'idor@example.com', line1: 'Line 1', city: 'Jaipur', state: 'Rajasthan', pincode: '302001' },
        paymentMethod: 'cod',
      }),
    });
    assert.equal(createOrderRes.status, 200);
    const created = await createOrderRes.json();
    assert.ok(created.order?.id);
    assert.ok(created.order?.viewToken);

    assert.equal((await fetch(`${WEB_BASE}/api/orders/${created.order.id}`)).status, 403);
    assert.equal((await fetch(`${WEB_BASE}/api/orders/${created.order.id}?k=wrong-token`)).status, 403);
    assert.equal((await fetch(`${WEB_BASE}/api/orders/${created.order.id}?k=${created.order.viewToken}`)).status, 200);
    assert.equal((await fetch(`${WEB_BASE}/api/orders/${created.order.id}`, { headers: adminHeader })).status, 200);

    // 7c-2. Direct PDF invoice download endpoint + IDOR check
    assert.equal((await fetch(`${WEB_BASE}/api/orders/${created.order.id}/invoice.pdf`)).status, 403);
    const pdfRes = await fetch(`${WEB_BASE}/api/orders/${created.order.id}/invoice.pdf?k=${created.order.viewToken}`);
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    assert.match(pdfRes.headers.get('content-disposition') || '', /attachment; filename="Koncept-Invoice-/);
    const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
    assert.equal(pdfBuf.subarray(0, 5).toString('ascii'), '%PDF-');

    // 7d. Upload magic-byte verification & SVG XSS sanitization
    const spoofForm = new FormData();
    spoofForm.append('file', new Blob(['#!/bin/sh\necho pwned'], { type: 'image/png' }), 'spoof.png');
    const spoofRes = await fetch(`${WEB_BASE}/api/uploads`, { method: 'POST', body: spoofForm });
    assert.equal(spoofRes.status, 400);

    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const validForm = new FormData();
    validForm.append('file', new Blob([pngHeader], { type: 'image/png' }), 'valid.png');
    const validRes = await fetch(`${WEB_BASE}/api/uploads`, { method: 'POST', body: validForm });
    assert.equal(validRes.status, 200);
    const validData = await validRes.json();
    const validPath = path.join(WEBSITE_BACKEND_DIR, 'uploads', path.basename(validData.url));
    if (fs.existsSync(validPath)) fs.unlinkSync(validPath);

    const svgForm = new FormData();
    svgForm.append('file', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="10" height="10"/></svg>'], { type: 'image/svg+xml' }), 'badge.svg');
    const svgRes = await fetch(`${WEB_BASE}/api/uploads`, { method: 'POST', body: svgForm });
    assert.equal(svgRes.status, 200);
    const svgData = await svgRes.json();
    const svgPath = path.join(WEBSITE_BACKEND_DIR, 'uploads', path.basename(svgData.url));
    const svgText = fs.readFileSync(svgPath, 'utf8');
    assert.equal(/<script/i.test(svgText), false);
    if (fs.existsSync(svgPath)) fs.unlinkSync(svgPath);

    // 7e. Shipping PIN estimator
    const badPin = await fetch(`${WEB_BASE}/api/shipping/estimate?pincode=0000&subtotal=300`);
    assert.equal(badPin.status, 400);
    const rjPin = await (await fetch(`${WEB_BASE}/api/shipping/estimate?pincode=302001&subtotal=300`)).json();
    assert.equal(rjPin.state, 'Rajasthan');
    assert.equal(rjPin.freeShipping, false);
    assert.equal(rjPin.fee, 49);
    assert.equal(rjPin.codAvailable, true);
    const freePin = await (await fetch(`${WEB_BASE}/api/shipping/estimate?pincode=400001&subtotal=2500`)).json();
    assert.equal(freePin.state, 'Maharashtra');
    assert.equal(freePin.freeShipping, true);
    assert.equal(freePin.fee, 0);
  });
});
