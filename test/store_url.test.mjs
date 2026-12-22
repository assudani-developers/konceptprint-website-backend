import test from 'node:test';
import assert from 'node:assert/strict';
import { storeUrl } from '../lib/storeUrl.js';

test('links and the way back from PhonePe always use a working shop address', () => {
  const keep = process.env.STORE_URL;
  const at = (v) => { if (v === undefined) delete process.env.STORE_URL; else process.env.STORE_URL = v; return storeUrl(); };
  assert.equal(at(undefined), 'https://konceptprint.com');
  assert.equal(at(''), 'https://konceptprint.com');
  assert.equal(at('https://konceptprint-website-frontend.vercel.app/'), 'https://konceptprint.com', 'the old address no longer opens');
  assert.equal(at('https://shop.example/'), 'https://shop.example');
  if (keep === undefined) delete process.env.STORE_URL; else process.env.STORE_URL = keep;
});
