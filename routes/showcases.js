import { Router } from 'express';
import { col, insert, update, slugify, code, getSettings } from '../lib/db.js';
import { optionalUser, requireAdmin } from '../lib/auth.js';
import { withMeta } from './catalog.js';
import { unitPrice, round2 } from '../lib/pricing.js';

const r = Router();
r.use(optionalUser);

const s = (v, n = 300) => (typeof v === 'string' ? v.trim().slice(0, n) : '');

function hydrateShowcase(sc, user) {
  const allProducts = col('products').filter((p) => p.active);
  const byId = Object.fromEntries(allProducts.map((p) => [p.id, withMeta(p, user)]));
  const products = (sc.productIds || [])
    .map((id) => byId[id])
    .filter(Boolean)
    .map((p) => {
      const customPrice = sc.customPrices?.[p.id];
      return customPrice != null ? { ...p, customUnit: Number(customPrice) } : p;
    });

  const shortlist = (sc.shortlist || []).map((item) => {
    const prod = byId[item.productId];
    if (!prod) return null;
    const qty = Math.max(prod.minQty || 1, Math.floor(Number(item.qty) || prod.minQty || 1));
    const custom = sc.customPrices?.[prod.id];
    const unit = custom != null ? Number(custom) : unitPrice(prod, qty, item.selections || {});
    return {
      ...item,
      qty,
      unit,
      total: round2(unit * qty),
      productName: prod.name,
      productImage: prod.images?.[0] || '',
      unitLabel: prod.unitLabel || 'pcs',
      minQty: prod.minQty || 1,
    };
  }).filter(Boolean);

  const subtotal = round2(shortlist.reduce((a, x) => a + x.total, 0));
  const discountPct = Math.max(0, Math.min(50, Number(sc.discountPct) || 0));
  const discount = round2((subtotal * discountPct) / 100);
  const taxable = Math.max(0, subtotal - discount);
  const gstRate = Number(getSettings().gstRate ?? 18);
  const gst = round2((taxable * gstRate) / 100);
  const total = Math.round(taxable + gst);

  return {
    ...sc,
    products,
    shortlist,
    quoteSummary: {
      subtotal,
      discountPct,
      discount,
      gstRate,
      gst,
      total,
      itemCount: shortlist.length,
      totalUnits: shortlist.reduce((a, x) => a + x.qty, 0),
    },
  };
}

r.get('/', requireAdmin, (req, res) => {
  const list = col('showcases').map((sc) => hydrateShowcase(sc, req.user));
  res.json(list);
});

r.get('/:slug', (req, res) => {
  const sc = col('showcases').find((x) => x.slug === req.params.slug || x.id === req.params.slug);
  if (!sc) return res.status(404).json({ error: 'Showcase not found' });
  if (req.query.track === '1') {
    update('showcases', sc.id, { views: (sc.views || 0) + 1, lastViewedAt: new Date().toISOString() });
  }
  const hydrated = hydrateShowcase(sc, req.user);
  const { phone, email, ...pub } = hydrated;
  res.json(pub);
});

r.post('/', requireAdmin, (req, res) => {
  const b = req.body || {};
  const clientName = s(b.clientName, 120);
  const company = s(b.company, 140) || clientName;
  if (!clientName && !company) return res.status(400).json({ error: 'Client or company name is required.' });
  const title = s(b.title, 160) || `Hand-picked for ${company}`;
  const baseSlug = slugify(`${company}-${title}`.slice(0, 48)) || 'showcase';
  const existingSlug = col('showcases').some((x) => x.slug === baseSlug);
  const slug = existingSlug ? `${baseSlug}-${Date.now().toString(36).slice(-4)}` : baseSlug;

  const productIds = Array.isArray(b.productIds) && b.productIds.length
    ? b.productIds.map((x) => s(x, 60)).filter(Boolean)
    : col('products').filter((p) => p.active && p.featured).slice(0, 8).map((p) => p.id);

  const shortlist = Array.isArray(b.shortlist) ? b.shortlist.map((i) => ({
    productId: s(i.productId, 60),
    qty: Math.max(1, Math.floor(Number(i.qty) || 1)),
    selections: i.selections && typeof i.selections === 'object' ? i.selections : {},
    brandingNote: s(i.brandingNote, 300),
    mockupUrl: s(i.mockupUrl, 500),
    mockupStatus: ['pending', 'approved', 'changes'].includes(i.mockupStatus) ? i.mockupStatus : 'pending',
    mockupFeedback: s(i.mockupFeedback, 300),
  })).filter((i) => i.productId) : [];

  const sc = insert('showcases', {
    number: code('SK'),
    slug,
    title,
    clientName: clientName || company,
    company,
    phone: s(b.phone, 40),
    email: s(b.email, 120).toLowerCase(),
    budgetLabel: s(b.budgetLabel, 60),
    notes: s(b.notes, 1000),
    discountPct: Math.max(0, Math.min(50, Number(b.discountPct) || 0)),
    validityDays: Math.max(1, Math.min(90, Number(b.validityDays) || 14)),
    productIds,
    customPrices: b.customPrices && typeof b.customPrices === 'object' ? b.customPrices : {},
    shortlist,
    quoteStatus: shortlist.length ? 'sent' : 'draft',
    quoteVersion: 1,
    poNumber: '',
    approvedBy: '',
    views: 0,
    userId: req.user?.id || null,
  });

  res.json(hydrateShowcase(sc, req.user));
});

r.patch('/:slug', (req, res) => {
  const sc = col('showcases').find((x) => x.slug === req.params.slug || x.id === req.params.slug);
  if (!sc) return res.status(404).json({ error: 'Showcase not found' });
  const b = req.body || {};
  const patch = {};

  for (const k of ['title', 'clientName', 'company', 'phone', 'email', 'budgetLabel', 'notes', 'poNumber', 'approvedBy']) {
    if (k in b) patch[k] = s(b[k], 1000);
  }
  if ('discountPct' in b) patch.discountPct = Math.max(0, Math.min(50, Number(b.discountPct) || 0));
  if (Array.isArray(b.productIds)) patch.productIds = b.productIds.map((x) => s(x, 60)).filter(Boolean);
  if (b.customPrices && typeof b.customPrices === 'object') patch.customPrices = b.customPrices;
  if (['draft', 'sent', 'approved', 'changes_requested'].includes(b.quoteStatus)) {
    patch.quoteStatus = b.quoteStatus;
    if (b.quoteStatus === 'sent') patch.quoteVersion = (sc.quoteVersion || 1) + 1;
  }

  if (Array.isArray(b.shortlist)) {
    patch.shortlist = b.shortlist.slice(0, 40).map((i) => ({
      productId: s(i.productId, 60),
      qty: Math.max(1, Math.floor(Number(i.qty) || 1)),
      selections: i.selections && typeof i.selections === 'object' ? i.selections : {},
      brandingNote: s(i.brandingNote, 300),
      mockupUrl: s(i.mockupUrl, 500),
      mockupStatus: ['pending', 'approved', 'changes'].includes(i.mockupStatus) ? i.mockupStatus : 'pending',
      mockupFeedback: s(i.mockupFeedback, 300),
    })).filter((i) => i.productId);
  }

  const updated = update('showcases', sc.id, patch);

  if (patch.quoteStatus === 'approved') {
    const hydrated = hydrateShowcase(updated, req.user);
    const existingLead = col('leads').find((l) => l.showcaseId === sc.id);
    if (!existingLead) {
      insert('leads', {
        name: updated.approvedBy || updated.clientName,
        company: updated.company,
        email: updated.email,
        phone: updated.phone,
        source: 'Showcase approval',
        stage: 'won',
        value: hydrated.quoteSummary.total,
        showcaseId: sc.id,
        tags: ['showcase', 'approved'],
        message: `Approved ${updated.number} (${hydrated.shortlist.length} items, ${hydrated.quoteSummary.totalUnits} units)${updated.poNumber ? ` · PO: ${updated.poNumber}` : ''}`,
      });
    }
  }

  res.json(hydrateShowcase(updated, req.user));
});

export default r;
