// Two databases on one Redis: a change in one must never appear in the other. Local databases only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const URL_A = process.env.TEST_DATABASE_URL || '';
const URL_B = process.env.TEST_DATABASE_URL_B || '';
const skip = URL_A && URL_B ? false : 'set TEST_DATABASE_URL and TEST_DATABASE_URL_B to two throwaway databases';

const child = (url, code) => spawn(process.execPath, ['--input-type=module', '-e', `
  const db = await import('./lib/db.js');
  const { buildSeed } = await import('./data/seed.js');
  await db.loadDb();
  ${code}
`], { cwd: DIR, env: { ...process.env, DATABASE_URL: url, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'inherit'] });
const lines = (p) => { p.text = ''; p.stdout.on('data', (d) => { p.text += d; }); return p; };
const until = async (fn) => { for (let i = 0; i < 100; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 100)); } throw new Error('timed out'); };

test('servers on one Redis share changes only with the same database', { skip }, async (t) => {
  const watch = 'console.log("READY"); setInterval(() => console.log("NAME=" + db.getSettings().storeName), 100);';
  const same = lines(child(URL_A, watch));
  const other = lines(child(URL_B, watch));
  t.after(() => { same.kill('SIGKILL'); other.kill('SIGKILL'); });
  await until(() => same.text.includes('READY') && other.text.includes('READY'));
  const writer = child(URL_A, 'db.setSettings({ storeName: "Only-A" }); await new Promise((r) => setTimeout(r, 500)); process.exit(0);');
  await new Promise((r) => writer.on('exit', r));
  await until(() => same.text.includes('NAME=Only-A'));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(other.text.includes('Only-A'), false);
});
