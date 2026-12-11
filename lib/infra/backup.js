import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

/**
 * Writes a gzip-compressed database snapshot under backupDir and retains the newest `keep` files.
 */
export async function runJsonBackup({ backupDir, serviceName, getSnapshot, keep = 14 }) {
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(backupDir, `${serviceName}-${stamp}.json.gz`);
  const payload = JSON.stringify({
    service: serviceName,
    createdAt: new Date().toISOString(),
    data: await getSnapshot(),
  });
  const gz = zlib.gzipSync(Buffer.from(payload, 'utf8'));
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, gz);
  fs.renameSync(tmp, file);

  const files = fs.readdirSync(backupDir)
    .filter((f) => f.startsWith(`${serviceName}-`) && f.endsWith('.json.gz'))
    .sort()
    .reverse();
  for (const stale of files.slice(keep)) {
    try { fs.unlinkSync(path.join(backupDir, stale)); } catch {}
  }
  return { file, bytes: gz.length, retained: Math.min(files.length, keep) };
}
