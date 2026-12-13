import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DISABLE_REDIS = '1';

const {
  cacheSet,
  cacheGet,
  cacheDelPrefix,
  getOrLoadWithStampedeGuard,
  runWithResilience,
  getAllCircuitBreakers,
  resetCircuitBreaker,
} = await import('../lib/infra/redisClient.js');
const { cursorPaginate } = await import('../lib/infra/pgAdapter.js');
const {
  currentRequestId,
  runWithCorrelationId,
  computePercentiles,
} = await import('../lib/infra/observability.js');

test('cache stampede protection collapses 200 concurrent cache misses into 1 loader call', async () => {
  await cacheDelPrefix('stampede:');
  let calls = 0;
  const loader = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 40));
    return { ok: true, ts: Date.now() };
  };

  const results = await Promise.all(
    Array.from({ length: 200 }, () => getOrLoadWithStampedeGuard('stampede:hot-product', 30, loader))
  );

  assert.equal(calls, 1);
  assert.equal(results.length, 200);
  assert.equal(results.every((r) => r.ts === results[0].ts), true);
});

test('cacheDelPrefix invalidates updated product/category caches immediately', async () => {
  await cacheSet('api:products:featured', [{ id: 'p1', price: 100 }], 60);
  assert.equal((await cacheGet('api:products:featured'))[0].price, 100);
  await cacheDelPrefix('api:products');
  assert.equal(await cacheGet('api:products:featured'), null);
});

test('circuit breaker opens after repeated failures, short-circuits immediately, and resets', async () => {
  resetCircuitBreaker('shiprocket');
  let invoked = 0;
  for (let i = 0; i < 3; i++) {
    await assert.rejects(
      () =>
        runWithResilience(
          'shiprocket',
          async () => {
            invoked += 1;
            throw new Error('upstream 503');
          },
          { maxAttempts: 1, failureThreshold: 3, resetMs: 60000, timeoutMs: 2000 }
        ),
      /upstream 503/
    );
  }
  assert.equal(invoked, 3);
  assert.equal(getAllCircuitBreakers().shiprocket.state, 'open');

  // Next call must fail fast without invoking the downstream callback
  await assert.rejects(
    () =>
      runWithResilience(
        'shiprocket',
        async () => {
          invoked += 1;
          return 'ok';
        },
        { maxAttempts: 1, failureThreshold: 3, resetMs: 60000 }
      ),
    (err) => err.circuitOpen === true
  );
  assert.equal(invoked, 3);

  resetCircuitBreaker('shiprocket');
  assert.equal(getAllCircuitBreakers().shiprocket.state, 'closed');
});

test('runWithResilience aborts requests exceeding explicit timeoutMs', async () => {
  resetCircuitBreaker('meta_capi');
  await assert.rejects(
    () =>
      runWithResilience(
        'meta_capi',
        ({ signal }) =>
          new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason || new Error('Aborted')));
          }),
        { maxAttempts: 1, failureThreshold: 10, timeoutMs: 35 }
      ),
    /timed out/i
  );
  resetCircuitBreaker('meta_capi');
});

test('cursorPaginate traverses items via keyset cursors without OFFSET gaps or duplicates', () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ id: `p${i + 1}`, createdAt: `2026-12-0${7 - i}T00:00:00Z` }));
  const p1 = cursorPaginate(items, { limit: 3 });
  assert.deepEqual(p1.items.map((x) => x.id), ['p1', 'p2', 'p3']);
  assert.equal(p1.hasMore, true);
  assert.ok(p1.nextCursor);

  const p2 = cursorPaginate(items, { cursor: p1.nextCursor, limit: 3 });
  assert.deepEqual(p2.items.map((x) => x.id), ['p4', 'p5', 'p6']);
  assert.equal(p2.hasMore, true);

  const p3 = cursorPaginate(items, { cursor: p2.nextCursor, limit: 3 });
  assert.deepEqual(p3.items.map((x) => x.id), ['p7']);
  assert.equal(p3.hasMore, false);
  assert.equal(p3.nextCursor, null);
});

test('correlation IDs propagate across async boundaries and P95/P99 latency math is accurate', async () => {
  const seen = await runWithCorrelationId('req-trace-777', async () => {
    await new Promise((r) => setTimeout(r, 5));
    return currentRequestId();
  });
  assert.equal(seen, 'req-trace-777');

  const samples = Array.from({ length: 100 }, (_, i) => i + 1);
  const stats = computePercentiles(samples);
  assert.equal(stats.p50, 50);
  assert.equal(stats.p95, 95);
  assert.equal(stats.p99, 99);
  assert.equal(stats.max, 100);
});
