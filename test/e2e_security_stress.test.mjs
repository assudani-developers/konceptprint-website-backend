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

test('Koncept Website Backend E2E, RBAC, Concurrency, Security & Stress Suite', async (t) => {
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
  await loadDb();
  await resetWithSeed(buildSeed());
  await close();
  await closeRedis();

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
});
