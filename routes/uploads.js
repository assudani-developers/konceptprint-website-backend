import { Router } from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { convertFileToWebp, isRasterImageExt } from '../lib/imageWebp.js';
import { cloudinaryConfigured, uploadFileToCloudinary } from '../lib/cloudinary.js';
import { insert } from '../lib/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ALLOWED = ['.pdf', '.png', '.jpg', '.jpeg', '.jfif', '.webp', '.gif', '.avif', '.tif', '.tiff', '.svg', '.ai', '.psd', '.cdr', '.eps', '.zip', '.xlsx', '.xls', '.csv', '.webm', '.m4a', '.mp4', '.aac', '.mp3', '.ogg', '.wav'];

const MIME_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'image/svg+xml': '.svg',
  'application/pdf': '.pdf',
  'audio/webm': '.webm',
  'video/webm': '.webm',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
  'audio/aac': '.aac',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
};

function resolveExt(file) {
  const raw = path.extname(file.originalname || '').toLowerCase();
  if (raw) return raw;
  const baseMime = String(file.mimetype || '').split(';')[0].trim().toLowerCase();
  return MIME_EXT[baseMime] || '';
}

function verifyAndSanitizeUpload(filePath, ext) {
  const buf = fs.readFileSync(filePath);
  if (!buf.length) return false;
  const hex = buf.subarray(0, 12).toString('hex');
  if (ext === '.png' && !hex.startsWith('89504e470d0a1a0a')) return false;
  if ((ext === '.jpg' || ext === '.jpeg') && !hex.startsWith('ffd8ff')) return false;
  if (ext === '.webp' && !(buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP')) return false;
  if (ext === '.pdf' && !buf.subarray(0, 5).toString('ascii').startsWith('%PDF-')) return false;
  if (ext === '.zip' && !hex.startsWith('504b0304') && !hex.startsWith('504b0506')) return false;
  if (ext === '.svg') {
    const cleaned = buf.toString('utf8')
      .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
      .replace(/<foreignObject[\s\S]*?>[\s\S]*?<\/foreignObject>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(['"])[\s\S]*?\1/gi, '')
      .replace(/javascript:/gi, '');
    fs.writeFileSync(filePath, cleaned, 'utf8');
  }
  return true;
}

export const upload = (exts = ALLOWED, maxMb = 25) =>
  multer({
    storage: multer.diskStorage({
      destination: UPLOAD_DIR,
      filename: (_req, file, cb) => {
        const ext = resolveExt(file);
        const base = path.basename(file.originalname || 'file', path.extname(file.originalname || '')).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40) || 'file';
        cb(null, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${base}${ext}`);
      },
    }),
    limits: { fileSize: maxMb * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const ok = exts.includes(resolveExt(file));
      cb(ok ? null : new Error(`File type not allowed. Use: ${exts.join(', ')}`), ok);
    },
  });

import { rateLimit } from '../lib/rateLimit.js';

const r = Router();
r.post('/', rateLimit({ windowMs: 10 * 60e3, max: 130 }), (req, res) => {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  upload().single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'No file received.' });
    const ext = resolveExt(req.file) || path.extname(req.file.filename).toLowerCase();
    if (!verifyAndSanitizeUpload(req.file.path, ext)) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: 'Uploaded file content does not match its extension.' });
    }
    let localPath = req.file.path;
    let finalSize = req.file.size;
    let format = ext.replace('.', '');
    try {
      if (isRasterImageExt(ext)) {
        try {
          const out = await convertFileToWebp(req.file.path);
          localPath = out.filePath;
          finalSize = out.size;
          format = 'webp';
        } catch (webpErr) {
          console.warn('[upload] webp conversion skipped:', webpErr.message);
        }
      }

      if (cloudinaryConfigured()) {
        try {
          const cloudRes = await uploadFileToCloudinary(localPath, {
            filename: path.basename(localPath),
            folder: 'koncept-website/artwork',
            mimeType: req.file.mimetype || 'application/octet-stream',
          });
          if (cloudRes?.url) {
            fs.unlink(localPath, () => {});
            try {
              insert('mediaAssets', {
                name: req.file.originalname,
                url: cloudRes.url,
                publicId: cloudRes.publicId,
                resourceType: cloudRes.resourceType,
                folder: 'artwork',
                size: cloudRes.bytes || finalSize,
                format: cloudRes.format || format,
              });
            } catch {}
            return res.json({
              url: cloudRes.url,
              publicId: cloudRes.publicId,
              name: req.file.originalname,
              size: cloudRes.bytes || finalSize,
              format: cloudRes.format || format,
              storage: 'cloudinary',
            });
          }
        } catch (cloudErr) {
          console.warn('[upload] cloudinary fallback to local storage:', cloudErr.message);
        }
      }

      return res.json({
        url: `/uploads/${path.basename(localPath)}`,
        name: req.file.originalname,
        size: finalSize,
        format,
        storage: 'local',
      });
    } catch (upErr) {
      fs.unlink(localPath, () => {});
      if (localPath !== req.file.path) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: upErr.message || 'Invalid or failed upload.' });
    }
  });
});
export default r;
