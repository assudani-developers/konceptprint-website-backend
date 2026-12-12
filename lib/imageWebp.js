import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

export const RASTER_IMAGE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.tif', '.tiff', '.bmp',
]);

export function isRasterImageExt(ext = '') {
  return RASTER_IMAGE_EXTS.has(String(ext || '').toLowerCase());
}

/**
 * Converts a buffer containing any supported raster image into an optimized WebP file,
 * auto-orienting and stripping metadata to keep uploads fast and privacy-safe.
 */
export async function saveBufferAsWebp(buffer, destDir, baseName, { quality = 84, maxWidth = 2000, animated = false } = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw new Error('Empty image buffer.');
  }
  fs.mkdirSync(destDir, { recursive: true });
  const safeBase = String(baseName || 'image').replace(/\.[^.]+$/, '') || 'image';
  const filename = `${safeBase}.webp`;
  const finalPath = path.join(destDir, filename);
  const tmpPath = path.join(destDir, `.tmp-${Date.now().toString(36)}-${filename}`);

  try {
    await sharp(buffer, { animated, limitInputPixels: 64000000 })
      .rotate()
      .resize({ width: maxWidth, height: maxWidth, fit: 'inside', withoutEnlargement: true })
      .webp({ quality, effort: 4 })
      .toFile(tmpPath);
    fs.renameSync(tmpPath, finalPath);
    const st = fs.statSync(finalPath);
    return { filePath: finalPath, filename, size: st.size };
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Converts an uploaded raster image file on disk into .webp in the same directory
 * and removes the original non-webp file.
 */
export async function convertFileToWebp(filePath, opts = {}) {
  const ext = path.extname(filePath).toLowerCase();
  if (!isRasterImageExt(ext)) {
    const st = fs.statSync(filePath);
    return { filePath, filename: path.basename(filePath), size: st.size, converted: false };
  }
  const buf = fs.readFileSync(filePath);
  const dir = path.dirname(filePath);
  const baseName = path.basename(filePath, ext);
  const res = await saveBufferAsWebp(buf, dir, baseName, { ...opts, animated: ext === '.gif' });
  if (path.resolve(res.filePath) !== path.resolve(filePath)) {
    try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
  return { ...res, converted: true };
}
