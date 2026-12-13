// Admin tools that a typical WooCommerce store has and this store lacked:
// size guides, blog posts (with categories), media library management and a wishlist report.
import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { col, findById, insert, update, remove, slugify, getSettings } from '../lib/db.js';
import { UPLOAD_DIR } from './uploads.js';
import { getCrawlStats } from '../lib/infra/crawlLog.js';
import { cloudinaryConfigured, deleteCloudinaryResource, listCloudinaryResources } from '../lib/cloudinary.js';

const r = Router();
const str = (v, n = 500) => String(v ?? '').trim().slice(0, n);
const managerOnly = (req, res, next) => (['owner', 'manager'].includes(req.admin.role || 'owner') ? next() : res.status(403).json({ error: 'Your staff role cannot do this. Ask the store owner.' }));
const uniqueSlug = (kind, wanted, id) => {
  let slug = slugify(wanted) || `item-${Date.now().toString(36)}`;
  if (col(kind).some((x) => x.slug === slug && x.id !== id)) slug += '-' + Date.now().toString(36).slice(-4);
  return slug;
};

// ---------- Size guides ----------
// A guide is a small table (columns × rows) plus a note and an optional image, linked to products.
const guideData = (b) => {
  const out = {};
  if ('name' in b) out.name = str(b.name, 100);
  if ('note' in b) out.note = str(b.note, 1500);
  if ('image' in b) out.image = str(b.image, 500);
  if ('unit' in b) out.unit = str(b.unit, 20);
  if (Array.isArray(b.columns)) out.columns = b.columns.map((c) => str(c, 40)).filter(Boolean).slice(0, 10);
  if (Array.isArray(b.rows)) {
    const width = (out.columns || b.columns || []).length || 10;
    out.rows = b.rows.filter((row) => Array.isArray(row) && row.some((c) => String(c ?? '').trim()))
      .slice(0, 40).map((row) => Array.from({ length: width }, (_, i) => str(row[i], 40)));
  }
  return out;
};
r.get('/size-guides', (_req, res) => res.json(col('sizeGuides')));
r.post('/size-guides', managerOnly, (req, res) => {
  const d = guideData(req.body);
  if (!d.name) return res.status(400).json({ error: 'Give the size guide a name.' });
  res.json(insert('sizeGuides', { columns: [], rows: [], note: '', image: '', unit: 'inches', ...d }));
});
r.put('/size-guides/:id', managerOnly, (req, res) => {
  const g = update('sizeGuides', req.params.id, guideData(req.body));
  g ? res.json(g) : res.status(404).json({ error: 'Not found' });
});
r.delete('/size-guides/:id', managerOnly, (req, res) => {
  for (const p of col('products').filter((x) => x.sizeGuideId === req.params.id)) update('products', p.id, { sizeGuideId: '' });
  res.json({ ok: remove('sizeGuides', req.params.id) });
});

// ---------- Blog ----------
const postData = (b) => {
  const out = {};
  for (const [k, n] of [['title', 200], ['excerpt', 400], ['cover', 500], ['coverAlt', 200], ['author', 80], ['category', 60], ['metaTitle', 200], ['metaDescription', 320]]) if (k in b) out[k] = str(b[k], n);
  if ('body' in b) out.body = String(b.body || '').slice(0, 80000);
  if (Array.isArray(b.tags)) out.tags = b.tags.map((t) => str(t, 30)).filter(Boolean).slice(0, 12);
  if ('published' in b) out.published = !!b.published;
  if ('featured' in b) out.featured = !!b.featured;
  if ('publishedAt' in b) out.publishedAt = str(b.publishedAt, 30);
  return out;
};
r.get('/posts', (_req, res) => res.json([...col('posts')].sort((a, b) => (b.publishedAt || b.createdAt || '').localeCompare(a.publishedAt || a.createdAt || ''))));
r.get('/posts/:id', (req, res) => {
  const p = findById('posts', req.params.id);
  p ? res.json(p) : res.status(404).json({ error: 'Not found' });
});
r.post('/posts', managerOnly, (req, res) => {
  const d = postData(req.body);
  if (!d.title) return res.status(400).json({ error: 'A post needs a title.' });
  d.slug = uniqueSlug('posts', req.body.slug || d.title);
  if (d.published && !d.publishedAt) d.publishedAt = new Date().toISOString();
  res.json(insert('posts', { body: '', excerpt: '', cover: '', tags: [], published: false, featured: false, author: req.admin.name || '', ...d }));
});
r.put('/posts/:id', managerOnly, (req, res) => {
  const prev = findById('posts', req.params.id);
  if (!prev) return res.status(404).json({ error: 'Not found' });
  const d = postData(req.body);
  if ('slug' in req.body) d.slug = uniqueSlug('posts', req.body.slug || d.title || prev.title, prev.id);
  if (d.published && !prev.publishedAt && !d.publishedAt) d.publishedAt = new Date().toISOString();
  res.json(update('posts', prev.id, d));
});
r.delete('/posts/:id', managerOnly, (req, res) => res.json({ ok: remove('posts', req.params.id) }));

// ---------- Media library ----------
// Lists every image with size and where it is used, and deletes files that are not in use.
const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg', '.avif', '.gif']);
const usedUrls = () => {
  const text = JSON.stringify([col('products'), col('categories'), col('posts'), col('sizeGuides'), col('pages'), getSettings()]);
  return text;
};
r.get('/media/library', async (_req, res) => {
  const text = usedUrls();
  const list = (dir, prefix) => (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    .filter((f) => IMG_EXT.has(path.extname(f).toLowerCase()))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      const url = `${prefix}/${f}`;
      return { name: f, url, size: st.size, modified: st.mtime.toISOString(), folder: prefix === '/uploads' ? 'uploads' : 'stock', inUse: text.includes(url) };
    })
    .sort((a, b) => b.modified.localeCompare(a.modified));

  const cloudByUrl = new Map();
  for (const a of col('mediaAssets')) {
    cloudByUrl.set(a.url, {
      name: a.name || path.basename(a.publicId || a.url),
      url: a.url,
      publicId: a.publicId || '',
      resourceType: a.resourceType || 'image',
      size: Number(a.size) || 0,
      modified: a.createdAt || new Date().toISOString(),
      folder: 'cloudinary',
      inUse: text.includes(a.url),
    });
  }
  if (cloudinaryConfigured()) {
    try {
      const remote = await listCloudinaryResources({ prefix: 'koncept-website', maxResults: 120 });
      for (const rItem of remote) {
        if (!cloudByUrl.has(rItem.url)) {
          cloudByUrl.set(rItem.url, { ...rItem, folder: 'cloudinary', inUse: text.includes(rItem.url) });
        }
      }
    } catch {}
  }

  const cloudList = [...cloudByUrl.values()].sort((a, b) => String(b.modified).localeCompare(String(a.modified)));
  res.json([...cloudList, ...list(UPLOAD_DIR, '/uploads'), ...list(path.join(UPLOAD_DIR, 'stock'), '/uploads/stock')]);
});
r.delete('/media/library/:name', managerOnly, async (req, res) => {
  const publicId = String(req.query.publicId || '').trim();
  if (publicId) {
    const asset = col('mediaAssets').find((a) => a.publicId === publicId);
    if (asset && usedUrls().includes(asset.url) && req.query.force !== '1') {
      return res.status(409).json({ error: 'This image is used on the site. Replace it there first.' });
    }
    await deleteCloudinaryResource(publicId, asset?.resourceType || 'image');
    if (asset) remove('mediaAssets', asset.id);
    return res.json({ ok: true });
  }
  const name = path.basename(String(req.params.name || ''));
  if (!name || !IMG_EXT.has(path.extname(name).toLowerCase())) return res.status(400).json({ error: 'Not an image file.' });
  const file = path.join(UPLOAD_DIR, name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'File not found.' });
  if (usedUrls().includes(`/uploads/${name}`) && req.query.force !== '1') return res.status(409).json({ error: 'This image is used on the site. Replace it there first.' });
  fs.unlinkSync(file);
  res.json({ ok: true });
});

// ---------- Wishlist report ----------
r.get('/wishlists', (_req, res) => {
  const counts = {};
  const people = {};
  for (const u of col('users')) {
    for (const id of u.wishlist || []) {
      counts[id] = (counts[id] || 0) + 1;
      (people[id] ||= []).push({ id: u.id, name: u.name, email: u.email, phone: u.phone || '' });
    }
  }
  const out = Object.entries(counts).map(([id, count]) => {
    const p = findById('products', id);
    return { productId: id, name: p?.name || 'Deleted product', slug: p?.slug || '', image: p?.images?.[0] || '', active: !!p?.active, count, customers: people[id].slice(0, 50) };
  }).sort((a, b) => b.count - a.count);
  res.json(out);
});

// ---------- Brands (from product data) ----------
r.get('/brands', (_req, res) => {
  const map = {};
  for (const p of col('products')) if (p.brand) map[p.brand] = (map[p.brand] || 0) + 1;
  res.json(Object.entries(map).map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name)));
});

// ---------- SEO bot crawl & 404/5xx analytics ----------
r.get('/seo/crawl-stats', async (_req, res) => {
  res.json(await getCrawlStats());
});

export default r;
