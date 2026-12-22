import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Pool } from 'pg';
import {
  acquireLock,
  releaseLock,
  cacheDelPrefix,
  connectRedis,
  createRedisSubscriber,
  getRedis,
  isRedisReady,
} from './redisClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

const DIRECT_COLLECTIONS = new Set([
  'users',
  'admins',
  'categories',
  'products',
  'orders',
  'payments',
  'stockMoves',
  'audit',
  'errorLogs',
]);

export function createPgStore({ serviceName, defaultDbName, buildInitialSeed, migrateState }) {
  const INSTANCE_ID = crypto.randomUUID();
  // Only servers of the same service on the same database may share changes. Redis channels are global, so
  // without this the website and app servers on one Redis would overwrite each other's settings and orders.
  const syncChannel = () => {
    let where = getDatabaseUrl();
    try { const u = new URL(where); where = `${u.username}@${u.host}${u.pathname}`; } catch {}
    return `${process.env.REDIS_PREFIX || 'kp:'}sync:${serviceName}:${crypto.createHash('sha256').update(where).digest('hex').slice(0, 12)}`;
  };
  let pool = null;
  let readPool = null;
  let state = null;
  let writeChain = Promise.resolve();
  let syncSub = null;
  let loaded = false;

  function getDatabaseUrl() {
    if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
    return `postgresql://localhost:5432/${defaultDbName}`;
  }

  function makePool(connectionString, maxDefault = 10) {
    const needsSsl =
      process.env.PGSSLMODE === 'require' ||
      /neon\.tech|supabase\.co|amazonaws\.com|render\.com/i.test(connectionString);
    const p = new Pool({
      connectionString,
      max: Number(process.env.PG_POOL_MAX) || maxDefault,
      min: Number(process.env.PG_POOL_MIN) || 1,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 8000,
      statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT_MS) || 30000,
      ssl: needsSsl ? { rejectUnauthorized: false } : false,
    });
    p.on('error', (err) => {
      console.error(`[${serviceName}:pg] idle pool error:`, err.message);
    });
    return p;
  }

  function getPool() {
    if (!pool) pool = makePool(getDatabaseUrl(), 10);
    return pool;
  }

  function getReadPool() {
    const replicaUrl = (process.env.DATABASE_READ_URL || '').trim();
    if (!replicaUrl || replicaUrl === getDatabaseUrl()) return getPool();
    if (!readPool) readPool = makePool(replicaUrl, 15);
    return readPool;
  }

  const queryRead = (sql, params) => getReadPool().query(sql, params);
  const queryWrite = (sql, params) => getPool().query(sql, params);

  function getPoolStats() {
    const w = pool;
    const r = readPool;
    return {
      readSplitEnabled: Boolean(r && r !== w),
      writePool: w ? { total: w.totalCount, idle: w.idleCount, waiting: w.waitingCount, max: w.options?.max } : null,
      readPool: r ? { total: r.totalCount, idle: r.idleCount, waiting: r.waitingCount, max: r.options?.max } : { sharedWithWrite: true },
    };
  }

  function queueWrite(fn) {
    const p = writeChain.then(fn).catch((err) => {
      console.error(`[${serviceName}:pg] async write error:`, err.message);
    });
    writeChain = p;
    return p;
  }

  function invalidateCollectionCache(colName) {
    if (['products', 'stockMoves'].includes(colName)) {
      cacheDelPrefix('api:products').catch(() => {});
      cacheDelPrefix('api:product:').catch(() => {});
      cacheDelPrefix('api:categories').catch(() => {});
      return;
    }
    if (colName === 'categories') {
      cacheDelPrefix('api:categories').catch(() => {});
      cacheDelPrefix('api:products').catch(() => {});
      return;
    }
    if (colName === 'settings') {
      cacheDelPrefix('api:settings').catch(() => {});
      cacheDelPrefix('api:seo-content').catch(() => {});
      cacheDelPrefix('api:products').catch(() => {});
      return;
    }
    if (colName === 'reviews') {
      cacheDelPrefix('api:products').catch(() => {});
      cacheDelPrefix('api:product:').catch(() => {});
      return;
    }
    cacheDelPrefix('api:').catch(() => {});
  }

  function publishSync(msg) {
    invalidateCollectionCache(msg?.colName);
    if (!isRedisReady()) return;
    try {
      getRedis().publish(syncChannel(), JSON.stringify({ instanceId: INSTANCE_ID, ...msg })).catch(() => {});
    } catch {}
  }

  function applySyncMessage(raw) {
    try {
      const msg = JSON.parse(raw);
      if (!msg || msg.instanceId === INSTANCE_ID || !state) return;
      const { op, colName, id, doc } = msg;
      if (op === 'root') {
        state[colName] = doc;
        return;
      }
      if (!state[colName]) state[colName] = [];
      const list = state[colName];
      if (op === 'upsert' && doc) {
        const idx = list.findIndex((x) => x.id === id);
        if (idx === -1) list.unshift(doc);
        else list[idx] = doc;
      } else if (op === 'delete') {
        const idx = list.findIndex((x) => x.id === id);
        if (idx !== -1) list.splice(idx, 1);
      }
    } catch {}
  }

  // The app may send a date as milliseconds. Postgres refuses that, and the row would then never be saved.
  const asDate = (v, fallback) => {
    if (!v) return fallback;
    const d = new Date(typeof v === 'string' && /^\d{12,14}$/.test(v) ? Number(v) : v);
    return Number.isNaN(d.getTime()) ? fallback : d.toISOString();
  };

  async function upsertRow(client, colName, doc) {
    const now = new Date().toISOString();
    const id = String(doc.id);
    const createdAt = asDate(doc.createdAt, now);
    const updatedAt = asDate(doc.updatedAt, now);

    switch (colName) {
      case 'users': {
        await client.query(
          `INSERT INTO users (id, name, email, login_id, phone, account_type, company, gstin, role_id, active, credit_allowed, credit_days, password_hash, last_login_at, data, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name, email = EXCLUDED.email, login_id = EXCLUDED.login_id, phone = EXCLUDED.phone,
             account_type = EXCLUDED.account_type, company = EXCLUDED.company, gstin = EXCLUDED.gstin,
             role_id = EXCLUDED.role_id, active = EXCLUDED.active, credit_allowed = EXCLUDED.credit_allowed,
             credit_days = EXCLUDED.credit_days, password_hash = EXCLUDED.password_hash,
             last_login_at = EXCLUDED.last_login_at, data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
          [
            id, doc.name || '', String(doc.email || '').toLowerCase(), doc.loginId ? String(doc.loginId).toLowerCase() : null,
            doc.phone || '', doc.accountType || 'personal', doc.company || '', doc.gstin || '',
            doc.roleId || null, doc.active !== false, !!doc.creditAllowed, Number(doc.creditDays) || 30,
            doc.passwordHash || '', asDate(doc.lastLoginAt, null), JSON.stringify(doc), createdAt, updatedAt,
          ]
        );
        break;
      }
      case 'admins': {
        const roleId = doc.role === 'staff' ? 'sales' : (doc.role || 'owner');
        await client.query(
          `INSERT INTO admins (id, name, email, role_id, active, password_hash, last_login_at, data, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name, email = EXCLUDED.email, role_id = EXCLUDED.role_id, active = EXCLUDED.active,
             password_hash = EXCLUDED.password_hash, last_login_at = EXCLUDED.last_login_at,
             data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
          [
            id, doc.name || '', String(doc.email || '').toLowerCase(), roleId, doc.active !== false,
            doc.passwordHash || '', asDate(doc.lastLoginAt, null), JSON.stringify(doc), createdAt, updatedAt,
          ]
        );
        break;
      }
      case 'categories': {
        await client.query(
          `INSERT INTO categories (id, slug, name, sort_order, active, data, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (id) DO UPDATE SET
             slug = EXCLUDED.slug, name = EXCLUDED.name, sort_order = EXCLUDED.sort_order,
             active = EXCLUDED.active, data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
          [id, doc.slug || id, doc.name || '', Number(doc.order) || 0, doc.active !== false, JSON.stringify(doc), createdAt, updatedAt]
        );
        break;
      }
      case 'products': {
        await client.query(
          `INSERT INTO products (id, slug, name, category_id, sku, track_stock, stock, low_stock, active, featured, data, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT (id) DO UPDATE SET
             slug = EXCLUDED.slug, name = EXCLUDED.name, category_id = EXCLUDED.category_id, sku = EXCLUDED.sku,
             track_stock = EXCLUDED.track_stock, stock = EXCLUDED.stock, low_stock = EXCLUDED.low_stock,
             active = EXCLUDED.active, featured = EXCLUDED.featured, data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
          [
            id, doc.slug || id, doc.name || '', doc.categoryId || null, doc.sku || '',
            doc.trackStock !== false, Number(doc.stock) || 0, Number(doc.lowStock) || 100,
            doc.active !== false, !!doc.featured, JSON.stringify(doc), createdAt, updatedAt,
          ]
        );
        break;
      }
      case 'orders': {
        await client.query(
          `INSERT INTO orders (id, order_number, invoice_no, idempotency_key, user_id, customer_email, status, payment_status, total, source, data, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT (id) DO UPDATE SET
             order_number = EXCLUDED.order_number, invoice_no = EXCLUDED.invoice_no,
             status = EXCLUDED.status, payment_status = EXCLUDED.payment_status,
             total = EXCLUDED.total, data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
          [
            id, doc.number || id, doc.invoiceNo || '', doc.idempotencyKey || null,
            doc.userId || null, String(doc.address?.email || '').toLowerCase(),
            doc.status || 'placed', doc.paymentStatus || 'pending', Number(doc.total) || 0,
            doc.source || 'web', JSON.stringify(doc), createdAt, updatedAt,
          ]
        );
        break;
      }
      case 'payments': {
        await client.query(
          `INSERT INTO payments (id, order_id, kind, status, amount, txn_id, idempotency_key, data, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (id) DO UPDATE SET
             status = EXCLUDED.status, amount = EXCLUDED.amount, txn_id = EXCLUDED.txn_id,
             data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
          [
            id, doc.orderId || null, doc.kind || 'payment', doc.status || 'pending',
            Number(doc.amount) || 0, doc.txnId || null, doc.idempotencyKey || null,
            JSON.stringify(doc), createdAt, updatedAt,
          ]
        );
        break;
      }
      case 'stockMoves': {
        await client.query(
          `INSERT INTO stock_moves (id, product_id, ref, move_type, delta, data, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
          [
            id, doc.productId || null, doc.ref || '', doc.type || doc.reason || '',
            Number(doc.delta ?? doc.change ?? doc.qty ?? 0), JSON.stringify(doc), asDate(doc.at, createdAt),
          ]
        );
        break;
      }
      case 'audit': {
        await client.query(
          `INSERT INTO audit_logs (id, actor_id, actor_name, action, entity, entity_id, data, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (id) DO NOTHING`,
          [
            id, doc.actorId || '', doc.by || doc.actorName || '', doc.action || '',
            doc.entity || '', doc.entityId || '', JSON.stringify(doc), asDate(doc.at, createdAt),
          ]
        );
        break;
      }
      case 'errorLogs': {
        await client.query(
          `INSERT INTO error_logs (id, service, level, method, path, status_code, message, stack, request_id, user_id, ip, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT (id) DO NOTHING`,
          [
            id, doc.service || serviceName, doc.level || 'error', doc.method || '', doc.path || '',
            Number(doc.statusCode) || 500, doc.message || '', doc.stack || '', doc.requestId || '',
            doc.userId || '', doc.ip || '', createdAt,
          ]
        );
        break;
      }
      default: {
        await client.query(
          `INSERT INTO collections (col_name, id, slug, status, owner_id, data, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (col_name, id) DO UPDATE SET
             slug = EXCLUDED.slug, status = EXCLUDED.status, owner_id = EXCLUDED.owner_id,
             data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
          [
            colName, id, doc.slug || doc.code || '', doc.status || doc.stage || '',
            doc.userId || doc.ownerId || '', JSON.stringify(doc), createdAt, updatedAt,
          ]
        );
      }
    }
  }

  async function deleteRow(client, colName, id) {
    const tableMap = {
      users: 'users',
      admins: 'admins',
      categories: 'categories',
      products: 'products',
      orders: 'orders',
      payments: 'payments',
      stockMoves: 'stock_moves',
      audit: 'audit_logs',
      errorLogs: 'error_logs',
    };
    const tbl = tableMap[colName];
    if (tbl) {
      await client.query(`DELETE FROM ${tbl} WHERE id = $1`, [String(id)]);
    } else {
      await client.query(`DELETE FROM collections WHERE col_name = $1 AND id = $2`, [colName, String(id)]);
    }
  }

  async function upsertRoot(client, key, val) {
    await client.query(
      `INSERT INTO app_config (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, JSON.stringify(val || {})]
    );
  }

  async function seedFullState(client, initial) {
    await upsertRoot(client, 'settings', initial.settings || {});
    if (initial.whatsapp) await upsertRoot(client, 'whatsapp', initial.whatsapp);
    const ordered = ['categories', 'users', 'admins', 'products', 'orders', 'payments', 'stockMoves', 'audit'];
    const keys = [...ordered, ...Object.keys(initial).filter((k) => !ordered.includes(k))];
    for (const k of keys) {
      const val = initial[k];
      if (k === 'settings' || k === 'whatsapp' || !Array.isArray(val)) continue;
      for (const doc of val) {
        if (doc && doc.id) await upsertRow(client, k, doc);
      }
    }
  }

  async function hydrateFromPg(p) {
    const fresh = {
      settings: {},
      whatsapp: {},
      users: [],
      admins: [],
      categories: [],
      products: [],
      orders: [],
      payments: [],
      stockMoves: [],
      audit: [],
      errorLogs: [],
    };
    const [cfg, uRows, aRows, cRows, pRows, oRows, payRows, smRows, auRows, colRows] = await Promise.all([
      p.query(`SELECT key, value FROM app_config`),
      p.query(`SELECT data FROM users ORDER BY created_at DESC`),
      p.query(`SELECT data FROM admins ORDER BY created_at DESC`),
      p.query(`SELECT data FROM categories ORDER BY sort_order ASC, created_at DESC`),
      p.query(`SELECT data FROM products ORDER BY created_at DESC`),
      p.query(`SELECT data FROM orders ORDER BY created_at DESC`),
      p.query(`SELECT data FROM payments ORDER BY created_at DESC`),
      p.query(`SELECT data FROM stock_moves ORDER BY created_at DESC LIMIT 2000`),
      p.query(`SELECT data FROM audit_logs ORDER BY created_at DESC LIMIT 1000`),
      p.query(`SELECT col_name, data FROM collections ORDER BY created_at DESC`),
    ]);
    for (const r of cfg.rows) fresh[r.key] = r.value || {};
    fresh.users = uRows.rows.map((r) => r.data);
    fresh.admins = aRows.rows.map((r) => r.data);
    fresh.categories = cRows.rows.map((r) => r.data);
    fresh.products = pRows.rows.map((r) => r.data);
    fresh.orders = oRows.rows.map((r) => r.data);
    fresh.payments = payRows.rows.map((r) => r.data);
    fresh.stockMoves = smRows.rows.map((r) => r.data);
    fresh.audit = auRows.rows.map((r) => r.data);
    for (const r of colRows.rows) {
      if (!fresh[r.col_name]) fresh[r.col_name] = [];
      fresh[r.col_name].push(r.data);
    }
    return fresh;
  }

  async function loadDb() {
    if (loaded && state) return state;
    await connectRedis();
    const p = getPool();
    const client = await p.connect();
    try {
      const reg = await client.query(`
        SELECT
          to_regclass('public.roles') AS r1,
          to_regclass('public.users') AS r2,
          to_regclass('public.categories') AS r3,
          to_regclass('public.products') AS r4,
          to_regclass('public.orders') AS r5,
          to_regclass('public.collections') AS r6,
          to_regclass('public.outbox_events') AS r7,
          to_regclass('public.error_logs') AS r8
      `);
      const schemaReady = Object.values(reg.rows[0] || {}).every(Boolean);
      if (!schemaReady) {
        await client.query('SET statement_timeout = 90000');
        await client.query(SCHEMA_SQL);
        await client.query('RESET statement_timeout').catch(() => {});
      }
      const { rows } = await client.query(`SELECT COUNT(*)::int AS cnt FROM categories`);
      if ((rows[0]?.cnt || 0) === 0) {
        const seed = buildInitialSeed();
        await client.query('BEGIN');
        await seedFullState(client, seed);
        await client.query('COMMIT');
        console.log(`[${serviceName}] Seeded PostgreSQL database cleanly.`);
      }
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch {}
      throw err;
    } finally {
      client.release();
    }

    state = await hydrateFromPg(p);
    if (migrateState) {
      const changed = migrateState(state);
      if (changed) await persistSnapshotDiff();
    }

    if (isRedisReady() && !syncSub) {
      syncSub = createRedisSubscriber((_ch, msg) => applySyncMessage(msg));
      if (syncSub) {
        try {
          if (syncSub.status === 'wait') await syncSub.connect();
          await syncSub.subscribe(syncChannel());
        } catch {}
      }
    }
    loaded = true;
    return state;
  }

  async function persistSnapshotDiff() {
    const p = getPool();
    const client = await p.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL statement_timeout = 120000');
      await seedFullState(client, state);
      await client.query('COMMIT');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch {}
      throw err;
    } finally {
      client.release();
    }
  }

  async function resetWithSeed(seedData) {
    const p = getPool();
    const client = await p.connect();
    try {
      await client.query('BEGIN');
      await client.query(`TRUNCATE TABLE collections, stock_moves, payments, orders, products, categories, admins, users, app_config, idempotency_keys, audit_logs, error_logs CASCADE`);
      await seedFullState(client, seedData);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    state = await hydrateFromPg(p);
    cacheDelPrefix('api:').catch(() => {});
    return state;
  }

  async function withTransaction(fn) {
    await writeChain;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch {}
      throw err;
    } finally {
      client.release();
    }
  }

  // Row-level locked stock reservation & atomic order insert.
  async function atomicStockDelta(client, lines) {
    const ids = [...new Set(lines.map((l) => l.productId))].sort();
    if (!ids.length) return;
    const { rows } = await client.query(
      `SELECT id, name, stock, track_stock, data FROM products WHERE id = ANY($1) ORDER BY id FOR UPDATE`,
      [ids]
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    const needed = {};
    const variantNeed = {}; // product id → variation id → pieces, for variations with their own stock
    for (const l of lines) {
      const v = l.variantStock ? (byId[l.productId]?.data?.variants || []).find((x) => x.id === l.variantId) : null;
      if (v && v.stock !== null && v.stock !== undefined) {
        const m = (variantNeed[l.productId] ||= {});
        m[v.id] = (m[v.id] || 0) + Number(l.qty || 0);
      } else needed[l.productId] = (needed[l.productId] || 0) + Number(l.qty || 0);
    }
    for (const id of ids) {
      const row = byId[id];
      if (!row) {
        const err = new Error('A product in your order is no longer available.');
        err.status = 400;
        throw err;
      }
      if (row.data?.stockStatus === 'onbackorder') continue; // may go below zero
      for (const v of row.data?.variants || []) {
        const want = variantNeed[id]?.[v.id] || 0;
        if (want && Number(v.stock) < want) {
          const err = new Error(`Only ${Math.max(0, Number(v.stock) || 0)} pcs of ${row.name} (${Object.values(v.match || {}).join(', ')}) left in stock.`);
          err.status = 409;
          throw err;
        }
      }
      if (row.track_stock && needed[id] && row.stock < needed[id]) {
        const err = new Error(`Only ${Math.max(0, row.stock)} pcs of ${row.name} left in stock.`);
        err.status = 409;
        throw err;
      }
    }
    for (const id of ids) {
      const row = byId[id];
      const takes = variantNeed[id];
      if (!row.track_stock && !takes) continue;
      const before = Number(row.stock) || 0;
      const after = row.track_stock ? before - (needed[id] || 0) : before;
      const variants = takes ? row.data.variants.map((v) => (takes[v.id] ? { ...v, stock: Number(v.stock) - takes[v.id] } : v)) : null;
      const nextData = { ...row.data, stock: after, ...(variants ? { variants } : {}), updatedAt: new Date().toISOString() };
      await client.query(`UPDATE products SET stock = $1, data = $2, updated_at = NOW() WHERE id = $3`, [after, JSON.stringify(nextData), id]);
      // Sync local memory copy cleanly after lock
      const memP = state.products.find((x) => x.id === id);
      if (memP) Object.assign(memP, { stock: after, ...(variants ? { variants } : {}) });
    }
    invalidateCollectionCache('products');
  }

  // Transactional Outbox write (must run inside the same DB transaction as order/payment commit).
  async function writeOutboxEvent(client, { eventType, aggregateId = '', payload = {}, correlationId = '' }) {
    const id = uid();
    await client.query(
      `INSERT INTO outbox_events (id, event_type, aggregate_id, payload, correlation_id, status, attempts, next_attempt_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', 0, NOW())`,
      [id, String(eventType), String(aggregateId), JSON.stringify(payload || {}), String(correlationId || '')]
    );
    return id;
  }

  async function drainOutboxBatch({ limit = 25, enqueueFn } = {}) {
    if (!pool || !enqueueFn) return { processed: 0, failed: 0 };
    const client = await getPool().connect();
    let rows = [];
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `SELECT id, event_type, aggregate_id, payload, correlation_id, attempts
         FROM outbox_events
         WHERE status = 'pending' AND next_attempt_at <= NOW()
         ORDER BY created_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [Math.max(1, Math.min(100, Number(limit) || 25))]
      );
      rows = res.rows;
      let processed = 0;
      let failed = 0;
      for (const row of rows) {
        try {
          await enqueueFn(row.event_type, row.payload, { correlationId: row.correlation_id || undefined });
          await client.query(
            `UPDATE outbox_events SET status = 'dispatched', dispatched_at = NOW(), last_error = '' WHERE id = $1`,
            [row.id]
          );
          processed += 1;
        } catch (err) {
          failed += 1;
          const nextAttempts = (Number(row.attempts) || 0) + 1;
          const permanentFail = nextAttempts >= 8;
          const delaySec = Math.min(300, 2 ** nextAttempts);
          await client.query(
            `UPDATE outbox_events
             SET status = $2, attempts = $3, last_error = $4, next_attempt_at = NOW() + ($5 || ' seconds')::interval
             WHERE id = $1`,
            [row.id, permanentFail ? 'failed' : 'pending', nextAttempts, String(err.message || 'Dispatch error').slice(0, 500), String(delaySec)]
          );
        }
      }
      await client.query('COMMIT');
      return { processed, failed };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch {}
      throw err;
    } finally {
      client.release();
    }
  }

  async function getOutboxStats() {
    if (!pool) return { pending: 0, dispatched: 0, failed: 0 };
    try {
      const { rows } = await queryRead(
        `SELECT status, COUNT(*)::int AS cnt FROM outbox_events GROUP BY status`
      );
      const map = Object.fromEntries(rows.map((r) => [r.status, r.cnt]));
      return { pending: map.pending || 0, dispatched: map.dispatched || 0, failed: map.failed || 0 };
    } catch {
      return { pending: 0, dispatched: 0, failed: 0 };
    }
  }

  async function retryFailedOutbox() {
    if (!pool) return 0;
    const { rowCount } = await getPool().query(
      `UPDATE outbox_events SET status = 'pending', attempts = 0, next_attempt_at = NOW() WHERE status = 'failed'`
    );
    return rowCount || 0;
  }

  const inProcLocks = new Map();

  async function withKeyMutex(lockKey, fn) {
    const prev = inProcLocks.get(lockKey) || Promise.resolve();
    let release;
    const next = new Promise((res) => { release = res; });
    const tail = prev.then(() => next, () => next);
    inProcLocks.set(lockKey, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (inProcLocks.get(lockKey) === tail) inProcLocks.delete(lockKey);
    }
  }

  async function runIdempotent({ key, scope, payload, fn }) {
    if (!key) return fn();
    const cleanKey = String(key).trim().slice(0, 128);
    const reqHash = crypto.createHash('sha256').update(JSON.stringify(payload || {})).digest('hex');
    const lockName = `idem:${scope}:${cleanKey}`;

    return withKeyMutex(lockName, async () => {
      let lockTok = null;
      for (let i = 0; i < 80; i++) {
        lockTok = await acquireLock(lockName, 10000);
        if (lockTok) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      try {
        const existing = await getPool().query(
          `SELECT status_code, response_body, request_hash FROM idempotency_keys WHERE key = $1 AND expires_at > NOW()`,
          [cleanKey]
        );
        // Could not get our turn and there is no answer yet: the first request is still running somewhere else.
        if (!lockTok && !existing.rows.length) return { statusCode: 409, body: { error: 'Your order is already being placed. Please wait a moment and try again.' } };
        if (existing.rows.length) {
          const row = existing.rows[0];
          if (row.request_hash !== reqHash) {
            return { conflict: true, statusCode: 409, body: { error: 'Idempotency-Key already used with a different request payload.' } };
          }
          return { duplicate: true, statusCode: row.status_code, body: row.response_body };
        }

        const out = await fn();
        const statusCode = out.statusCode || 200;
        const body = out.body ?? out;
        // Only success is remembered: after "out of stock" or a typo the same customer must be able to try again.
        if (statusCode < 400) {
          await getPool().query(
            `INSERT INTO idempotency_keys (key, scope, request_hash, status_code, response_body, expires_at)
             VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '24 hours')
             ON CONFLICT (key) DO UPDATE SET scope = EXCLUDED.scope, request_hash = EXCLUDED.request_hash, status_code = EXCLUDED.status_code,
               response_body = EXCLUDED.response_body, expires_at = EXCLUDED.expires_at
             WHERE idempotency_keys.expires_at <= NOW()`,
            [cleanKey, scope, reqHash, statusCode, JSON.stringify(body)]
          );
        }
        return { duplicate: false, statusCode, body };
      } finally {
        if (lockTok) await releaseLock(lockName, lockTok);
      }
    });
  }

  const col = (name) => {
    if (!state) throw new Error('Database not loaded yet. Call await loadDb() first.');
    if (!state[name]) state[name] = [];
    return state[name];
  };

  const getSettings = () => state.settings || {};
  const setSettings = (patch) => {
    state.settings = { ...(state.settings || {}), ...patch };
    queueWrite(() => upsertRoot(getPool(), 'settings', state.settings));
    publishSync({ op: 'root', colName: 'settings', doc: state.settings });
    return state.settings;
  };

  const getRoot = (key) => state[key];
  const patchRoot = (key, patch) => {
    state[key] = { ...(state[key] || {}), ...patch };
    queueWrite(() => upsertRoot(getPool(), key, state[key]));
    publishSync({ op: 'root', colName: key, doc: state[key] });
    return state[key];
  };

  const findById = (name, id) => col(name).find((x) => x.id === id);

  function insert(name, doc) {
    const now = new Date().toISOString();
    const row = { ...doc, id: doc.id || uid(), createdAt: doc.createdAt || now };
    col(name).unshift(row);
    queueWrite(() => upsertRow(getPool(), name, row));
    publishSync({ op: 'upsert', colName: name, id: row.id, doc: row });
    return row;
  }

  function update(name, id, patch) {
    const row = findById(name, id);
    if (!row) return null;
    Object.assign(row, patch, { updatedAt: new Date().toISOString() });
    queueWrite(() => upsertRow(getPool(), name, row));
    publishSync({ op: 'upsert', colName: name, id: row.id, doc: row });
    return row;
  }

  function remove(name, id) {
    const list = col(name);
    const i = list.findIndex((x) => x.id === id);
    if (i === -1) return false;
    list.splice(i, 1);
    queueWrite(() => deleteRow(getPool(), name, id));
    publishSync({ op: 'delete', colName: name, id });
    return true;
  }

  function save() {
    // Kept for legacy callers that mutate a row directly (e.g. adjustStock); sync modified products/records cleanly.
    queueWrite(async () => {
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        for (const p of state.products || []) await upsertRow(client, 'products', p);
        await client.query('COMMIT');
      } catch (err) {
        try { await client.query('ROLLBACK'); } catch {}
        throw err;
      } finally {
        client.release();
      }
    });
    cacheDelPrefix('api:').catch(() => {});
  }

  async function flush() {
    await writeChain;
  }

  async function close() {
    await flush();
    if (syncSub) try { await syncSub.quit(); } catch {}
    if (readPool && readPool !== pool) try { await readPool.end(); } catch {}
    if (pool) try { await pool.end(); } catch {}
    loaded = false;
  }

  return {
    getPool,
    getReadPool,
    queryRead,
    queryWrite,
    getPoolStats,
    loadDb,
    resetWithSeed,
    withTransaction,
    atomicStockDelta,
    writeOutboxEvent,
    drainOutboxBatch,
    getOutboxStats,
    retryFailedOutbox,
    invalidateCollectionCache,
    runIdempotent,
    flush,
    close,
    col,
    getSettings,
    setSettings,
    getRoot,
    patchRoot,
    findById,
    insert,
    update,
    remove,
    save,
    getSnapshot: async () => hydrateFromPg(getPool()),
    // Waits its turn behind earlier writes: two connections saving the same row at once made one of them fail.
    upsertRowDirect: (colName, doc) => {
      const p = writeChain.then(() => upsertRow(getPool(), colName, doc));
      writeChain = p.catch((err) => { console.error(`[${serviceName}:pg] direct write error:`, err.message); });
      return p;
    },
    isDirectCollection: (name) => DIRECT_COLLECTIONS.has(name),
  };
}

/**
 * Keyset / cursor pagination helper avoiding SQL OFFSET N scans at large table sizes.
 * Cursor encodes `{ k, id }` as base64url. Items must already be ordered consistently with `compareKey`.
 */
export function cursorPaginate(items = [], { cursor = '', limit = 24, maxLimit = 100, keyFn = (x) => String(x.createdAt || ''), idFn = (x) => String(x.id || '') } = {}) {
  const safeLimit = Math.max(1, Math.min(maxLimit, Number(limit) || 24));
  let startAfter = null;
  if (cursor) {
    try {
      startAfter = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    } catch {
      startAfter = null;
    }
  }

  let startIdx = 0;
  if (startAfter && startAfter.id !== undefined) {
    const idx = items.findIndex((x) => idFn(x) === String(startAfter.id));
    if (idx !== -1) startIdx = idx + 1;
    else if (startAfter.k !== undefined) {
      startIdx = items.findIndex((x) => String(keyFn(x)) < String(startAfter.k));
      if (startIdx === -1) startIdx = items.length;
    }
  }

  const slice = items.slice(startIdx, startIdx + safeLimit);
  const hasMore = startIdx + slice.length < items.length;
  const last = slice[slice.length - 1];
  const nextCursor = hasMore && last
    ? Buffer.from(JSON.stringify({ k: keyFn(last), id: idFn(last) }), 'utf8').toString('base64url')
    : null;

  return { items: slice, nextCursor, hasMore, total: items.length };
}

export const uid = () => crypto.randomBytes(8).toString('hex').slice(0, 12) + Date.now().toString(36).slice(-4);
export const code = (prefix) => `${prefix}-${Math.floor(100000 + Math.random() * 900000)}`;
export const slugify = (s = '') => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
