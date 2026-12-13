import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getSettings } from './db.js';
import { runWithResilience } from './infra/redisClient.js';

const RASTER_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp', '.tif', '.tiff']);
const MEDIA_AV_EXTS = new Set(['.webm', '.m4a', '.mp3', '.ogg', '.wav', '.mp4', '.mov']);

function cloudinaryCfg() {
  let st = {};
  try { st = getSettings() || {}; } catch {}
  return {
    cloudName: String(st.cloudinaryCloudName || process.env.CLOUDINARY_CLOUD_NAME || '').trim(),
    apiKey: String(st.cloudinaryApiKey || process.env.CLOUDINARY_API_KEY || '').trim(),
    apiSecret: String(st.cloudinaryApiSecret || process.env.CLOUDINARY_API_SECRET || '').trim(),
  };
}

export function cloudinaryConfigured() {
  const c = cloudinaryCfg();
  return Boolean(c.cloudName && c.apiKey && c.apiSecret);
}

export function cloudinaryStatus() {
  const c = cloudinaryCfg();
  return {
    configured: Boolean(c.cloudName && c.apiKey && c.apiSecret),
    cloudName: c.cloudName || null,
  };
}

export function detectCloudinaryResourceType(ext = '') {
  const e = String(ext || '').toLowerCase();
  if (RASTER_EXTS.has(e) || e === '.svg') return 'image';
  if (MEDIA_AV_EXTS.has(e)) return 'video';
  return 'raw';
}

export function signCloudinaryParams(params = {}, apiSecret) {
  const entries = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);
  return crypto.createHash('sha1').update(`${entries.join('&')}${apiSecret}`).digest('hex');
}

export function optimizedCloudinaryUrl(secureUrl, { ext = '', resourceType = 'image' } = {}) {
  const url = String(secureUrl || '');
  if (!url || resourceType !== 'image' || String(ext).toLowerCase() === '.svg') return url;
  if (url.includes('/image/upload/') && !url.includes('/image/upload/f_')) {
    return url.replace('/image/upload/', '/image/upload/f_webp,q_auto/');
  }
  return url;
}

export async function uploadBufferToCloudinary(
  buffer,
  {
    filename = 'upload.webp',
    folder = 'koncept-website/media',
    publicId = '',
    resourceType,
    mimeType = 'application/octet-stream',
  } = {}
) {
  const { cloudName, apiKey, apiSecret } = cloudinaryCfg();
  if (!cloudName || !apiKey || !apiSecret) {
    return null;
  }

  const ext = path.extname(filename).toLowerCase();
  const resType = resourceType || detectCloudinaryResourceType(ext);
  const timestamp = Math.floor(Date.now() / 1000);
  const cleanPublicId = publicId ? String(publicId).replace(/[^a-zA-Z0-9/_-]+/g, '-').replace(/^-|-$/g, '') : '';

  const signPayload = {
    folder,
    ...(cleanPublicId ? { public_id: cleanPublicId } : {}),
    timestamp,
  };
  const signature = signCloudinaryParams(signPayload, apiSecret);

  return runWithResilience('cloudinary', async ({ signal }) => {
    const fd = new FormData();
    fd.append('file', new Blob([buffer], { type: mimeType }), filename);
    fd.append('api_key', apiKey);
    fd.append('timestamp', String(timestamp));
    fd.append('folder', folder);
    if (cleanPublicId) fd.append('public_id', cleanPublicId);
    fd.append('signature', signature);

    const res = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/${resType}/upload`, {
      method: 'POST',
      signal,
      body: fd,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.secure_url) {
      const msg = data?.error?.message || `Cloudinary upload failed (HTTP ${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return {
      url: optimizedCloudinaryUrl(data.secure_url, { ext, resourceType: resType }),
      secureUrl: data.secure_url,
      publicId: data.public_id,
      resourceType: data.resource_type || resType,
      format: data.format || ext.replace('.', ''),
      bytes: Number(data.bytes) || buffer.length,
      width: data.width || null,
      height: data.height || null,
    };
  }, { maxAttempts: 3, baseDelayMs: 1000, failureThreshold: 10, resetMs: 120e3, timeoutMs: 25000 });
}

export async function uploadFileToCloudinary(filePath, opts = {}) {
  const buf = fs.readFileSync(filePath);
  const filename = opts.filename || path.basename(filePath);
  return uploadBufferToCloudinary(buf, { ...opts, filename });
}

export async function listCloudinaryResources({ prefix = 'koncept-website', resourceType = 'image', maxResults = 100 } = {}) {
  const { cloudName, apiKey, apiSecret } = cloudinaryCfg();
  if (!cloudName || !apiKey || !apiSecret) return [];
  const auth = Buffer.from(`${apiKey}:${apiSecret}`).toString('base64');

  return runWithResilience('cloudinary', async ({ signal }) => {
    const qs = new URLSearchParams({
      type: 'upload',
      prefix,
      max_results: String(Math.min(500, Math.max(1, Number(maxResults) || 100))),
    });
    const res = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/resources/${resourceType}?${qs}`, {
      method: 'GET',
      signal,
      headers: { Authorization: `Basic ${auth}` },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.error?.message || `Cloudinary list failed (HTTP ${res.status})`);
      err.status = res.status;
      throw err;
    }
    return (data.resources || []).map((r) => ({
      publicId: r.public_id,
      name: `${path.basename(r.public_id)}${r.format ? `.${r.format}` : ''}`,
      url: optimizedCloudinaryUrl(r.secure_url, { ext: r.format ? `.${r.format}` : '', resourceType: r.resource_type }),
      size: Number(r.bytes) || 0,
      modified: r.created_at || new Date().toISOString(),
      folder: 'cloudinary',
      resourceType: r.resource_type || resourceType,
    }));
  }, { maxAttempts: 2, baseDelayMs: 800, failureThreshold: 10, resetMs: 120e3, timeoutMs: 10000 });
}

export async function deleteCloudinaryResource(publicId, resourceType = 'image') {
  const { cloudName, apiKey, apiSecret } = cloudinaryCfg();
  if (!cloudName || !apiKey || !apiSecret || !publicId) return false;
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signCloudinaryParams({ public_id: publicId, timestamp }, apiSecret);

  return runWithResilience('cloudinary', async ({ signal }) => {
    const fd = new FormData();
    fd.append('public_id', publicId);
    fd.append('api_key', apiKey);
    fd.append('timestamp', String(timestamp));
    fd.append('signature', signature);
    const res = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/${resourceType}/destroy`, {
      method: 'POST',
      signal,
      body: fd,
    });
    const data = await res.json().catch(() => ({}));
    return res.ok && (data.result === 'ok' || data.result === 'not found');
  }, { maxAttempts: 2, baseDelayMs: 800, failureThreshold: 10, resetMs: 120e3, timeoutMs: 10000 });
}
