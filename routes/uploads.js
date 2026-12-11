import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');

const ALLOWED = ['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.ai', '.psd', '.cdr', '.eps', '.zip', '.xlsx', '.xls', '.csv', '.webm', '.m4a', '.mp3', '.ogg', '.wav'];

export const upload = (exts = ALLOWED, maxMb = 25) =>
  multer({
    storage: multer.diskStorage({
      destination: UPLOAD_DIR,
      filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        const base = path.basename(file.originalname, ext).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40) || 'file';
        cb(null, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${base}${ext}`);
      },
    }),
    limits: { fileSize: maxMb * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const ok = exts.includes(path.extname(file.originalname).toLowerCase());
      cb(ok ? null : new Error(`File type not allowed. Use: ${exts.join(', ')}`), ok);
    },
  });

import { rateLimit } from '../lib/rateLimit.js';

const r = Router();
r.post('/', rateLimit({ windowMs: 10 * 60e3, max: 40 }), (req, res) => {
  upload().single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'No file received.' });
    res.json({ url: `/uploads/${req.file.filename}`, name: req.file.originalname, size: req.file.size });
  });
});
export default r;
