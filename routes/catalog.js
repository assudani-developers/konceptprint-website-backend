import fs from 'fs';
import { checkPincodeServiceability, shiprocketConfigured } from '../lib/shiprocket.js';
import path from 'path';
import sharp from 'sharp';
import { Router } from 'express';
import { col, cursorPaginate, getSettings, insert, findById, update } from '../lib/db.js';
import { optionalUser, requireUser } from '../lib/auth.js';
import { unitPrice, priceView, round2 } from '../lib/pricing.js';
import { findCoupon, checkCoupon, classShipping, priceLines } from '../lib/commerce.js';
import { available, backorder, inSearch, inShop, inStock } from '../lib/variants.js';
import { productSeo } from '../lib/productSeo.js';
import { rateLimit } from '../lib/rateLimit.js';
import { sendMail } from '../lib/mailer.js';
import { storeUrl } from '../lib/storeUrl.js';
import { renderNotificationEmail } from '../lib/emailTemplates.js';
import { getOrLoadWithStampedeGuard } from '../lib/infra/redisClient.js';
import { getSeoContent } from '../lib/seoContentSeed.js';
import { UPLOAD_DIR } from './uploads.js';

const r = Router();
r.use(optionalUser);

const setCdnCacheHeader = (req, res, maxAge = 30, sMaxAge = 120) => {
  if (!req.user) {
    res.setHeader('Cache-Control', `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=300`);
    res.setHeader('Vary', 'Authorization');
  } else {
    res.setHeader('Cache-Control', 'private, no-store');
  }
};

// A category plus all of its sub-categories (any depth).
export function categoryTree(id) {
  const ids = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of col('categories')) if (c.parentId && ids.has(c.parentId) && !ids.has(c.id)) { ids.add(c.id); grew = true; }
  }
  return ids;
}

const inCategories = (p, ids) => ids.has(p.categoryId) || (p.categoryIds || []).some((id) => ids.has(id));

export function buildRatingMap() {
  const map = new Map();
  for (const r of col('reviews')) {
    if (r.status !== 'approved' || !r.productId) continue;
    const entry = map.get(r.productId) || { sum: 0, count: 0 };
    entry.sum += Number(r.rating) || 0;
    entry.count += 1;
    map.set(r.productId, entry);
  }
  return map;
}

export function ratingFor(productId, ratingsMap) {
  if (ratingsMap) {
    const entry = ratingsMap.get(productId);
    return { rating: entry?.count ? Math.round((entry.sum / entry.count) * 10) / 10 : 0, reviews: entry?.count || 0 };
  }
  const rs = col('reviews').filter((x) => x.productId === productId && x.status === 'approved');
  return { rating: rs.length ? Math.round((rs.reduce((a, x) => a + x.rating, 0) / rs.length) * 10) / 10 : 0, reviews: rs.length };
}

const isDummyLatin = (txt = '') => /\b(lorem ipsum|nulla sit amet|consectetur adipiscing|dolor sit amet|sed do eiusmod|quis nostrud)\b/i.test(String(txt || ''));

// Product as the current visitor should see it (reseller prices, rating, stock state).
export const withMeta = (p, user, ctx = {}) => {
  const settings = ctx.settings || getSettings();
  const view = priceView(p, user, settings);
  const priced = { ...p, ...view };
  const sorted = [...view.tiers].sort((a, b) => a.min - b.min);
  // Purchase cost, stock thresholds and import bookkeeping stay private.
  const {
    resellerTiers, costPrice, lowStock, source, sourceId, imageAlts, imageAltText, focusKeyword, seoKeywords, ogImage, noindex, status, variants, vendor, ...pub
  } = priced;
  const blankSorted = [...(view.blankTiers || [])].sort((a, b) => a.min - a.min);
  const cat = ctx.catById ? ctx.catById.get(p.categoryId) : col('categories').find((c) => c.id === p.categoryId);
  if (isDummyLatin(pub.short)) pub.short = `Custom printed ${cat?.name ? cat.name.toLowerCase() : 'merchandise'} with pre-press proof & pan-India delivery.`;
  if (isDummyLatin(pub.description)) pub.description = pub.short;
  const sortedBlank = [...(view.blankTiers || [])].sort((a, b) => a.min - b.min);
  const blank = sortedBlank.length
    ? { blankMinQty: sortedBlank[0].min, blankFrom: unitPrice(priced, sortedBlank.at(-1).min, {}, 'blank'), blankStartingAt: unitPrice(priced, sortedBlank[0].min, {}, 'blank') }
    : {};
  const minQty = sorted[0]?.min || 1;
  // "From" prices look at every variation that can be bought.
  const picks = [{}, ...(p.variants || []).filter((v) => v.active !== false && v.price > 0).map((v) => v.match)];
  const lowest = (at) => Math.min(...picks.map((sel) => unitPrice(priced, at, sel)));
  const lowestUnit = lowest(sorted.at(-1)?.min || 1);
  const ship = classShipping([p], settings);
  const reviewsOn = p.reviewsEnabled !== false;
  return {
    ...pub,
    ...(p.variants?.length ? { variants: p.variants.map(({ id, match, price, sku, image, active, ...v }) => ({ id, match, price, sku, image, active, stock: available(p, { ...v, active }) })) } : {}),
    ...(reviewsOn ? ratingFor(p.id, ctx.ratingsMap) : { rating: 0, reviews: 0 }),
    seo: productSeo(p, { category: cat?.name || '', from: lowestUnit, minQty }),
    ...(ship.extra ? { shippingExtra: ship.extra } : {}),
    ...(ship.allFree ? { shippingFree: true } : {}),
    category: cat ? { id: cat.id, slug: cat.slug, name: cat.name } : null,
    startingAt: lowest(minQty),
    lowestUnit,
    retailLowestUnit: view.retailTiers ? unitPrice(p, [...p.tiers].sort((a, b) => b.min - a.min)[0]?.min || 1) : undefined,
    minQty,
    inStock: inStock(p, minQty),
    stock: p.stockStatus === 'outofstock' ? 0 : p.trackStock && !backorder(p) ? p.stock : null,
    blankEnabled: settings.wholesaleEnabled !== false && !!sortedBlank.length,
    ...blank,
  };
};

export const toCardProduct = (p) => {
  const {
    description, customFields, specs, highlights, relatedIds, fbtIds, retailTiers, quantities,
    metaTitle, metaDescription, videoUrl, personalisationNote, options, sizes, tags, hsn, vendor, barcode, weight,
    sizeGuideId, brand, variants, seo, faqs, crossSellIds, categoryIds, purchaseNote, length, width, height, ...rest
  } = p;
  // A card cannot ask for a name or a photo, so its button opens the product page instead.
  const ask = variants?.length > 0 || (customFields || []).some((f) => f.required && !f.default);
  return { ...rest, images: (p.images || []).slice(0, 2), ...(ask ? { needsOptions: true } : {}) };
};

r.get('/settings', async (req, res) => {
  setCdnCacheHeader(req, res, 30, 120);
  const out = await getOrLoadWithStampedeGuard('api:settings', 60, () => {
    const s = getSettings();
    const keys = ['logo', 'logoAlt', 'favicon', 'storeName', 'tagline', 'phone', 'whatsapp', 'email', 'address', 'gstRate', 'freeShippingAbove', 'shippingFee', 'businessDiscount', 'resellerDiscount', 'bulkQuoteMin', 'retailEnabled', 'businessEnabled', 'resellerEnabled', 'wholesaleEnabled', 'bulkQuotesEnabled', 'reviewsEnabled', 'couponsEnabled', 'maintenanceMode', 'maintenanceMessage', 'announcementEnabled', 'announcement', 'announcementCode', 'announcementHref', 'announcementBg', 'announcementColor', 'announcementMarquee', 'announcementSpeedSec', 'offerPopupEnabled', 'offerPopupBadge', 'offerPopupTitle', 'offerPopupSubtitle', 'offerPopupCode', 'offerPopupCtaLabel', 'offerPopupCtaHref', 'offerPopupImage', 'offerPopupImageAlt', 'offerPopupExpiresAt', 'offerPopupDelayMs', 'offers', 'seo', 'instagram', 'facebook', 'linkedin', 'gstin', 'heroWords', 'stats', 'testimonials', 'upiId', 'bankDetails', 'storeState', 'codEnabled', 'codFee', 'codMaxOrder', 'shippingZones', 'prepaidDiscountPct', 'home', 'legalName', 'grievanceName', 'grievanceEmail', 'grievancePhone', 'policyUpdated', 'youtube', 'twitter', 'pinterest', 'gaId', 'gtmId', 'metaPixelId', 'googleVerification', 'bingVerification', 'brandColor', 'accentColor', 'customCss', 'headerLinks', 'footerColumns', 'headerCtaLabel', 'headerCtaHref', 'footerAbout', 'copyrightText', 'whatsappButton', 'whatsappButtonText', 'blogEnabled', 'wishlistEnabled', 'sizeGuidesEnabled', 'catalogues', 'deliveryMetro', 'deliveryOther', 'dropshippingEnabled'];
    return Object.fromEntries(keys.map((k) => [k, s[k]]));
  });
  res.json(out);
});

r.get('/seo-content', async (req, res) => {
  setCdnCacheHeader(req, res, 60, 300);
  const out = await getOrLoadWithStampedeGuard('api:seo-content', 120, () => getSeoContent(getSettings()));
  res.json(out);
});

r.get('/categories', async (req, res) => {
  setCdnCacheHeader(req, res, 30, 120);
  const out = await getOrLoadWithStampedeGuard('api:categories', 60, () => {
    const products = col('products').filter(inShop);
    return col('categories').filter((c) => c.active).sort((a, b) => a.order - b.order)
      .map((c) => { const ids = categoryTree(c.id); return { ...c, parentId: c.parentId || '', count: products.filter((p) => inCategories(p, ids)).length }; });
  });
  res.json(out);
});

r.get('/products', async (req, res) => {
  setCdnCacheHeader(req, res, 30, 120);
  const cacheKey = !req.user ? `api:products:${JSON.stringify(req.query)}` : '';
  const buildProducts = () => {
    const { category, q, featured, corporate, sort, ids } = req.query;
    const settings = getSettings();
    const cats = col('categories');
    const catById = new Map(cats.map((c) => [c.id, c]));
    const ratingsMap = buildRatingMap();
    const ctx = { settings, catById, ratingsMap };

    // Asked for by id (cart, wishlist): every live product. A search and the shop pages follow the product's visibility.
    let list = col('products').filter(ids || req.query.crossFor ? (p) => p.active : q ? inSearch : inShop)
      .sort((a, b) => (Number(a.menuOrder) || 0) - (Number(b.menuOrder) || 0));
    if (req.query.crossFor) {
      const from = new Set(String(req.query.crossFor).split(',').slice(0, 50));
      const wanted = [...new Set(col('products').filter((p) => from.has(p.id)).flatMap((p) => p.crossSellIds || []))].filter((id) => !from.has(id));
      list = wanted.map((id) => list.find((p) => p.id === id)).filter(Boolean);
    }
    if (category) {
      const cat = cats.find((c) => c.slug === category || c.id === category);
      const idSet = cat ? categoryTree(cat.id) : new Set();
      list = list.filter((p) => inCategories(p, idSet));
    }
    if (ids) {
      const set = new Set(String(ids).split(','));
      list = list.filter((p) => set.has(p.id));
    }
    if (req.query.blank === '1') list = list.filter((p) => p.blankEnabled && p.blankTiers?.length);
    if (featured === '1') list = list.filter((p) => p.featured);
    if (corporate === '1') list = list.filter((p) => p.corporate);
    if (q) {
      const terms = String(q).toLowerCase().split(/\s+/).filter(Boolean);
      list = list.filter((p) => {
        const hay = [p.name, p.short, p.description, p.sku, (p.tags || []).join(' '), p.focusKeyword, ...(p.variants || []).map((v) => v.sku), catById.get(p.categoryId)?.name].join(' ').toLowerCase();
        return terms.every((t) => hay.includes(t) || hay.includes(t.replace(/s$/, '')));
      });
    }
    let out = list.map((p) => withMeta(p, req.user, ctx));
    const max = Number(req.query.max);
    if (max > 0) out = out.filter((p) => p.startingAt * (p.minQty || 1) <= max);
    if (sort === 'price-asc') out.sort((a, b) => a.lowestUnit - b.lowestUnit);
    if (sort === 'price-desc') out.sort((a, b) => b.lowestUnit - a.lowestUnit);
    if (sort === 'popular') out.sort((a, b) => b.reviews - a.reviews || Number(b.featured) - Number(a.featured));
    if (sort === 'new') out.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    if (req.query.view === 'card') {
      out = out.map(toCardProduct);
    }

    if (req.query.cursor || req.query.paginated === '1') {
      return cursorPaginate(out, {
        cursor: req.query.cursor || '',
        limit: Number(req.query.limit) || 24,
        keyFn: (x) => String(x.createdAt || ''),
      });
    }
    const lim = Number(req.query.limit);
    if (lim > 0) out = out.slice(0, Math.min(2000, lim));
    return out;
  };

  const result = cacheKey
    ? await getOrLoadWithStampedeGuard(cacheKey, 60, buildProducts)
    : buildProducts();
  res.json(result);
});

r.get('/products/:slug', async (req, res) => {
  setCdnCacheHeader(req, res, 20, 90);
  const slug = String(req.params.slug || '');
  const buildProduct = () => {
    const p = col('products').find((x) => (x.slug === slug || x.id === slug) && x.active);
    if (!p) return null;
    const pick = (ids) => (ids || []).map((id) => col('products').find((x) => x.id === id && x.active && x.id !== p.id)).filter(Boolean);
    const related = pick(p.relatedIds).slice(0, 4);
    for (const x of col('products')) if (related.length < 4 && inShop(x) && x.categoryId === p.categoryId && x.id !== p.id && !related.includes(x)) related.push(x);
    const fill = related.length < 4 ? col('products').filter((x) => inShop(x) && x.featured && x.id !== p.id && !related.includes(x)).slice(0, 4 - related.length) : [];
    const fbt = pick(p.fbtIds).slice(0, 4);
    const settings = getSettings();
    const guide = p.sizeGuideId && settings.sizeGuidesEnabled !== false ? col('sizeGuides').find((g) => g.id === p.sizeGuideId) : null;
    const reviews = p.reviewsEnabled === false ? [] : col('reviews').filter((x) => x.productId === p.id && x.status === 'approved').slice(0, 30)
      .map(({ id, name, rating, title, text, verified, createdAt }) => ({ id, name, rating, title, text, verified, createdAt }));
    return { product: withMeta(p, req.user), related: [...related, ...fill].map((x) => withMeta(x, req.user)), fbt: fbt.map((x) => withMeta(x, req.user)), sizeGuide: guide || null, reviews };
  };

  const data = !req.user
    ? await getOrLoadWithStampedeGuard(`api:product:${slug}`, 60, buildProduct)
    : buildProduct();
  if (!data) return res.status(404).json({ error: 'Product not found' });
  res.json(data);
});

r.post('/products/:id/reviews', requireUser, rateLimit({ windowMs: 60 * 60e3, max: 10 }), (req, res) => {
  if (getSettings().reviewsEnabled === false) return res.status(403).json({ error: 'Customer reviews are currently disabled.' });
  const p = findById('products', req.params.id);
  if (!p) return res.status(404).json({ error: 'Product not found' });
  if (p.reviewsEnabled === false) return res.status(403).json({ error: 'Reviews are switched off for this product.' });
  const rating = Math.round(Number(req.body.rating));
  const text = String(req.body.text || '').trim().slice(0, 1500);
  if (!(rating >= 1 && rating <= 5) || text.length < 5) return res.status(400).json({ error: 'Please add a star rating and a few words.' });
  const verified = col('orders').some((o) => (o.userId === req.user.id || o.address.email === req.user.email) && o.status !== 'cancelled' && o.items.some((i) => i.productId === p.id));
  const existing = col('reviews').find((x) => x.productId === p.id && x.userId === req.user.id);
  const status = getSettings().autoApproveReviews ? 'approved' : 'pending';
  const data = { productId: p.id, productName: p.name, userId: req.user.id, name: req.user.name, rating, title: String(req.body.title || '').trim().slice(0, 120), text, verified, status };
  const review = existing ? update('reviews', existing.id, data) : insert('reviews', data);
  res.json({ review, message: status === 'approved' ? 'Thanks! Your review is live.' : 'Thanks! Your review will appear after a quick check.' });
});

r.get('/reviews', (_req, res) => {
  const list = col('reviews').filter((x) => x.status === 'approved').slice(0, 40)
    .map(({ id, productId, productName, name, role, rating, title, text, verified, createdAt }) => ({
      id, productId, productName: productName || 'Koncept Print Studio', name, role, rating, title, text, verified, createdAt,
    }));
  const count = list.length;
  const average = count ? Math.round((list.reduce((a, x) => a + x.rating, 0) / count) * 10) / 10 : 0;
  res.json({ reviews: list, count, average });
});

r.post('/reviews', rateLimit({ windowMs: 60 * 60e3, max: 12 }), (req, res) => {
  if (getSettings().reviewsEnabled === false) return res.status(403).json({ error: 'Customer reviews are currently disabled.' });
  const rating = Math.round(Number(req.body.rating));
  const text = String(req.body.text || '').trim().slice(0, 1500);
  const name = req.user?.name || String(req.body.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: 'Please add your name.' });
  if (!(rating >= 1 && rating <= 5) || text.length < 5) return res.status(400).json({ error: 'Please select a star rating and write a short review.' });
  const prod = req.body.productId ? findById('products', req.body.productId) : null;
  if (prod?.reviewsEnabled === false) return res.status(403).json({ error: 'Reviews are switched off for this product.' });
  const verified = !!(req.user && col('orders').some((o) => (o.userId === req.user.id || o.address?.email === req.user.email) && o.status !== 'cancelled' && (!prod || o.items.some((i) => i.productId === prod.id))));
  const status = getSettings().autoApproveReviews ? 'approved' : 'pending';
  const review = insert('reviews', {
    productId: prod?.id || null,
    productName: prod?.name || 'Koncept Print Studio',
    userId: req.user?.id || null,
    name,
    role: String(req.body.role || req.user?.company || '').trim().slice(0, 80),
    rating,
    title: String(req.body.title || '').trim().slice(0, 120),
    text,
    verified,
    status,
  });
  res.json({ review, message: status === 'approved' ? 'Thanks! Your review is now live.' : 'Thanks! Your review was submitted for approval.' });
});

r.post('/coupons/validate', rateLimit({ windowMs: 10 * 60e3, max: 60 }), (req, res) => {
  if (getSettings().couponsEnabled === false) return res.status(403).json({ error: 'Promo codes are currently paused.' });
  const c = findCoupon(req.body.code);
  const priced = Array.isArray(req.body.items) && req.body.items.length ? priceLines(req.body.items, req.user) : { lines: [] };
  const lines = priced.lines || [];
  const subtotal = lines.length ? round2(lines.reduce((a, l) => a + l.total, 0)) : Number(req.body.subtotal) || 0;
  const chk = checkCoupon(c, { user: req.user, email: String(req.body.email || '').toLowerCase(), lines: lines.length ? lines : [{ total: subtotal }], subtotal });
  if (chk.error) return res.status(400).json({ error: chk.error });
  res.json({ code: c.code, type: c.type, value: c.value, minOrder: c.minOrder, maxDiscount: c.maxDiscount || null, description: c.description || '' });
});

// ---------- Abandoned-cart capture ----------
// The storefront saves the cart (and the contact details once typed at checkout) so the
// store can follow up on checkouts that were not completed.
r.put('/carts/:id', rateLimit({ windowMs: 10 * 60e3, max: 120 }), (req, res) => {
  const id = String(req.params.id).replace(/[^\w-]/g, '').slice(0, 64);
  if (id.length < 8) return res.status(400).json({ error: 'Bad cart id' });
  const items = (Array.isArray(req.body.items) ? req.body.items : []).slice(0, 50).map((i) => ({
    productId: String(i.productId || ''), qty: Math.max(1, Math.floor(Number(i.qty) || 1)), mode: i.mode === 'blank' ? 'blank' : 'print',
    selections: i.selections && typeof i.selections === 'object' ? i.selections : {}, sizes: i.sizes || null,
    ...(i.custom && typeof i.custom === 'object' ? { custom: Object.fromEntries(Object.entries(i.custom).slice(0, 20).map(([k, v]) => [String(k).slice(0, 60), String(v ?? '').slice(0, 14000)])) } : {}),
  }));
  const s = (v, n = 120) => String(v || '').trim().slice(0, n);
  const priced = items.length ? priceLines(items, req.user) : { lines: [] };
  const subtotal = priced.lines ? round2(priced.lines.reduce((a, l) => a + l.total, 0)) : 0;
  const existing = findById('carts', id);
  if (existing?.orderId) return res.json({ ok: true });
  const data = {
    items, subtotal, itemCount: items.length, userId: req.user?.id || existing?.userId || null,
    email: s(req.body.email).toLowerCase() || existing?.email || req.user?.email || '',
    phone: s(req.body.phone) || existing?.phone || req.user?.phone || '',
    name: s(req.body.name) || existing?.name || req.user?.name || '',
    stage: req.body.stage === 'checkout' ? 'checkout' : existing?.stage || 'cart',
  };
  existing ? update('carts', id, data) : insert('carts', { id, ...data });
  res.json({ ok: true });
});
r.get('/carts/:id', (req, res) => {
  const c = findById('carts', String(req.params.id));
  if (!c) return res.status(404).json({ error: 'Cart not found' });
  res.json({ items: c.items });
});

// ---------- First-party visit analytics (no cookies, no third parties) ----------
const today = () => new Date(Date.now() + 5.5 * 36e5).toISOString().slice(0, 10); // IST day
r.post('/track', rateLimit({ windowMs: 60e3, max: 120 }), (req, res) => {
  const b = req.body || {};
  const day = today();
  let d = findById('traffic', day);
  if (!d) d = insert('traffic', { id: day, sessions: 0, pageviews: 0, productViews: {}, addToCart: 0, checkouts: 0, sources: {}, devices: {}, pages: {} });
  const type = ['view', 'product', 'add_to_cart', 'checkout'].includes(b.type) ? b.type : 'view';
  if (type === 'view' || type === 'product') {
    d.pageviews++;
    const path = String(b.path || '/').split('?')[0].slice(0, 80);
    d.pages[path] = (d.pages[path] || 0) + 1;
  }
  if (b.newSession) {
    d.sessions++;
    let src = 'Direct';
    try {
      const ref = b.ref ? new URL(String(b.ref)).hostname.replace(/^www\./, '') : '';
      const utm = String(b.utm || '').slice(0, 30);
      src = utm || (ref && !ref.includes('localhost') ? (/google\./.test(ref) ? 'Google' : /instagram|facebook|fb\.|t\.co|linkedin|whatsapp|wa\.me/.test(ref) ? 'Social' : ref) : 'Direct');
    } catch { /* bad referrer */ }
    d.sources[src] = (d.sources[src] || 0) + 1;
    const dev = ['mobile', 'tablet', 'desktop', 'app'].includes(b.device) ? b.device : 'desktop';
    d.devices[dev] = (d.devices[dev] || 0) + 1;
  }
  if (type === 'product' && b.productId) d.productViews[String(b.productId).slice(0, 40)] = (d.productViews[String(b.productId).slice(0, 40)] || 0) + 1;
  if (type === 'add_to_cart') d.addToCart++;
  if (type === 'checkout') d.checkouts++;
  update('traffic', day, {});
  res.json({ ok: true });
});

// ---------- Blog ----------
const postCard = ({ id, slug, title, excerpt, cover, coverAlt, author, category, tags, featured, publishedAt, updatedAt }) => ({ id, slug, title, excerpt, cover, coverAlt, author, category, tags, featured, publishedAt, updatedAt });
const livePosts = () => (getSettings().blogEnabled === false ? [] : col('posts').filter((p) => p.published && (!p.publishedAt || p.publishedAt <= new Date().toISOString())))
  .sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''));
r.get('/posts', (req, res) => {
  let list = livePosts();
  if (req.query.category) list = list.filter((p) => (p.category || '').toLowerCase() === String(req.query.category).toLowerCase());
  if (req.query.tag) list = list.filter((p) => (p.tags || []).some((t) => t.toLowerCase() === String(req.query.tag).toLowerCase()));
  res.json(list.slice(0, 100).map(postCard));
});
r.get('/posts/:slug', (req, res) => {
  const all = livePosts();
  const p = all.find((x) => x.slug === req.params.slug);
  if (!p) return res.status(404).json({ error: 'Post not found' });
  const more = all.filter((x) => x.id !== p.id && (x.category === p.category || (x.tags || []).some((t) => (p.tags || []).includes(t)))).slice(0, 3);
  res.json({ post: p, more: more.map(postCard) });
});

// ---------- Content pages ----------
const POLICY_ALIASES = {
  privacy: 'privacy-policy',
  'privacy-policy': 'privacy-policy',
  terms: 'terms-and-conditions',
  'terms-and-conditions': 'terms-and-conditions',
  refund: 'refund-cancellation-policy',
  'refund-policy': 'refund-cancellation-policy',
  'refund-cancellation': 'refund-cancellation-policy',
  'refund-cancellation-policy': 'refund-cancellation-policy',
  shipping: 'shipping-policy',
  'shipping-policy': 'shipping-policy',
  'cookie-policy': 'cookie-policy',
  disclaimer: 'disclaimer',
  'artwork-ip-policy': 'artwork-ip-policy',
  'grievance-redressal': 'grievance-redressal',
  'data-safety': 'data-safety',
  'account-deletion': 'account-deletion',
};

function sellerCompliance(s = getSettings()) {
  return {
    legalName: s.legalName || s.storeName || 'Koncept Print',
    storeName: s.storeName || 'Koncept Print',
    gstin: s.gstin || '',
    address: s.address || '',
    email: s.email || '',
    phone: s.phone || '',
    grievanceName: s.grievanceName || 'Grievance Officer — Koncept Print Studio',
    grievanceEmail: s.grievanceEmail || s.email || 'konceptprinters@gmail.com',
    grievancePhone: s.grievancePhone || s.phone || '',
    policyUpdated: s.policyUpdated || '2026-12-14',
  };
}

function interpolatePolicyBody(raw, s) {
  const info = sellerCompliance(s);
  const map = {
    storeName: info.storeName,
    legalName: info.legalName,
    email: info.email,
    phone: info.phone,
    address: info.address || 'India',
    gstin: info.gstin || 'Available on issued tax invoices',
    grievanceName: info.grievanceName,
    grievanceEmail: info.grievanceEmail,
    grievancePhone: info.grievancePhone,
    updated: info.policyUpdated,
  };
  return String(raw || '').replace(/\{\{(\w+)\}\}/g, (_, k) => map[k] ?? '');
}

r.get('/pages', (_req, res) => {
  res.json(col('pages').filter((p) => p.published).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map(({ slug, title, group, summary, showInFooter, updatedAt }) => ({ slug, title, group, summary, showInFooter, updatedAt })));
});
r.get('/pages/:slug', (req, res) => {
  const p = col('pages').find((x) => x.slug === req.params.slug && x.published);
  p ? res.json(p) : res.status(404).json({ error: 'Page not found' });
});

r.get('/policies', (req, res) => {
  setCdnCacheHeader(req, res, 60, 300);
  const s = getSettings();
  const seller = sellerCompliance(s);
  const storeBase = storeUrl();
  const legal = col('pages')
    .filter((p) => p.published && p.group === 'legal')
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map(({ slug, title, summary, updatedAt }) => ({
      slug,
      title,
      summary: summary || '',
      updatedAt: seller.policyUpdated || (updatedAt ? String(updatedAt).slice(0, 10) : ''),
      url: `${storeBase}/policies/${slug}`,
    }));
  res.json({ policyUpdated: seller.policyUpdated, seller, policies: legal });
});

r.get('/policies/:slug', (req, res) => {
  setCdnCacheHeader(req, res, 60, 300);
  const raw = String(req.params.slug || '').trim().toLowerCase();
  const slug = POLICY_ALIASES[raw] || raw;
  const p = col('pages').find((x) => x.slug === slug && x.published);
  if (!p) return res.status(404).json({ error: 'Policy not found' });
  const s = getSettings();
  const seller = sellerCompliance(s);
  const storeBase = storeUrl();
  res.json({
    ...p,
    renderedBody: interpolatePolicyBody(p.body, s),
    seller,
    updatedAt: seller.policyUpdated || (p.updatedAt ? String(p.updatedAt).slice(0, 10) : ''),
    url: `${storeBase}/policies/${p.slug}`,
  });
});

const PIN_STATES = [
  [/^11/, 'Delhi'], [/^12|^13/, 'Haryana'], [/^14|^15|^16/, 'Punjab'], [/^17/, 'Himachal Pradesh'],
  [/^18|^19/, 'Jammu & Kashmir'], [/^2[0-8]/, 'Uttar Pradesh'], [/^3[0-4]/, 'Rajasthan'], [/^3[6-9]/, 'Gujarat'],
  [/^4[0-4]/, 'Maharashtra'], [/^4[5-8]/, 'Madhya Pradesh'], [/^49/, 'Chhattisgarh'], [/^5[0-3]/, 'Telangana'],
  [/^5[6-9]/, 'Karnataka'], [/^6[0-4]/, 'Tamil Nadu'], [/^6[7-9]/, 'Kerala'], [/^7[0-4]/, 'West Bengal'],
  [/^75|^76|^77/, 'Odisha'], [/^78/, 'Assam'], [/^8[0-5]/, 'Bihar'],
];

r.get('/shipping/estimate', rateLimit({ tier: 'quote', windowMs: 60e3, max: 120 }), async (req, res) => {
  const pin = String(req.query.pincode || '').replace(/\D/g, '');
  if (!/^[1-9]\d{5}$/.test(pin)) return res.status(400).json({ error: 'Enter a valid 6-digit Indian PIN code.' });
  const s = getSettings();
  const state = (PIN_STATES.find(([re]) => re.test(pin))?.[1]) || 'Rest of India';
  const zones = Array.isArray(s.shippingZones) ? s.shippingZones : [];
  const zone = zones.find((z) => (z.states || []).some((st) => st.toLowerCase() === state.toLowerCase()))
    || zones.find((z) => !(z.states || []).length)
    || { name: state, fee: s.shippingFee ?? 79, freeAbove: s.freeShippingAbove ?? 999, days: state === 'Rajasthan' ? '2–3 days' : '4–7 days' };

  const subtotal = Math.max(0, Number(req.query.subtotal) || 0);
  const freeShipping = subtotal >= (zone.freeAbove || 999);
  const one = req.query.productId ? findById('products', String(req.query.productId)) : null;
  const cls = classShipping(one ? [one] : [], s);
  const fee = (freeShipping || cls.allFree ? 0 : (zone.fee ?? 79)) + cls.extra;
  const nums = String(zone.days || '3-6').match(/\d+/g)?.map(Number) || [3, 6];
  // Real courier answer when Shiprocket is connected; the zone table answers if it is slow or down.
  const live = shiprocketConfigured() ? await Promise.race([checkPincodeServiceability({ pincode: pin }), new Promise((ok) => { setTimeout(() => ok(null), 4000).unref(); })]).catch(() => null) : null;
  const courierDays = live?.live && live.etd ? Math.ceil((new Date(live.etd).getTime() - Date.now()) / 864e5) : NaN;
  if (courierDays > 0 && courierDays < 30) { nums[0] = courierDays; nums[1] = courierDays + 2; }
  const addDaysFmt = (d) => new Date(Date.now() + (d + 2) * 864e5).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
  res.json({
    pincode: pin,
    state,
    serviceable: live?.live ? live.serviceable : true,
    zoneName: zone.name || state,
    deliveryWindow: zone.days || '4–7 days',
    estimatedFrom: addDaysFmt(nums[0] || 3),
    estimatedTo: addDaysFmt(nums[1] || nums[0] || 6),
    fee,
    freeAbove: zone.freeAbove || 999,
    freeShipping: fee === 0,
    codAvailable: s.codEnabled !== false && (s.codMaxOrder ? subtotal <= s.codMaxOrder : true),
  });
});

// ---------- Contact, product and general inquiries → CRM lead ----------
const INQUIRY = {
  contact: { source: 'Contact form', tags: [] },
  reseller: { source: 'Reseller application', tags: ['reseller'] },
  product: { source: 'Product inquiry', tags: ['product'] },
  dropshipping: { source: 'Dropshipping request', tags: ['dropshipping'] },
  callback: { source: 'Callback request', tags: ['callback'] },
  bulk: { source: 'Bulk order enquiry', tags: ['bulk'] },
  order: { source: 'Order help', tags: ['order-help'] },
};
r.post('/contact', rateLimit({ windowMs: 60 * 60e3, max: 10 }), (req, res) => {
  const s = (v, n = 300) => String(v || '').trim().slice(0, n);
  const b = req.body || {};
  if (s(b.website)) return res.json({ ok: true }); // honeypot field, filled only by bots
  const kind = INQUIRY[b.kind] ? b.kind : 'contact';
  if (kind === 'reseller' && getSettings().resellerEnabled === false) {
    return res.status(403).json({ error: 'New reseller applications are currently closed.' });
  }
  const lead = { name: s(b.name), email: s(b.email).toLowerCase(), phone: s(b.phone), company: s(b.company), message: s(b.message, 3000) };
  if (!lead.name || (!lead.email && !lead.phone)) return res.status(400).json({ error: 'Please add your name and a phone number or email.' });
  if (lead.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email)) return res.status(400).json({ error: 'That email address does not look right.' });
  const orderNumber = s(b.orderNumber, 30).toUpperCase();
  if (['contact', 'bulk', 'order'].includes(kind) && !lead.message) return res.status(400).json({ error: 'Please add a short message.' });
  const product = kind === 'product' ? col('products').find((p) => p.id === b.productId) : null;
  const qty = Math.max(0, Math.floor(Number(b.qty) || 0));
  const subject = s(b.subject, 80);
  const message = [orderNumber && `Order: ${orderNumber}`, subject && `Topic: ${subject}`, product && `Product: ${product.name}${qty ? ` × ${qty}` : ''}`, s(b.deadline, 40) && `Needed by: ${s(b.deadline, 40)}`, s(b.instagram, 200) && `Instagram: ${s(b.instagram, 200)}`, lead.message].filter(Boolean).join('\n');
  insert('leads', { ...lead, message, enquiry: true, ...(orderNumber ? { orderNumber } : {}), city: s(b.city), source: INQUIRY[kind].source, stage: 'new', value: product && qty ? Math.round(unitPrice(product, qty) * qty) : 0, productId: product?.id || null, tags: INQUIRY[kind].tags });
  sendMail({
    to: getSettings().email,
    subject: `New ${INQUIRY[kind].source.toLowerCase()} from ${lead.name}`,
    text: [lead.name, lead.company, lead.phone, lead.email, message].filter(Boolean).join('\n'),
    html: renderNotificationEmail({
      eyebrow: INQUIRY[kind].source,
      title: `New inquiry from ${lead.name}`,
      intro: message || 'New customer inquiry received from the storefront.',
      rows: [
        { label: 'Name', value: lead.name },
        ...(lead.company ? [{ label: 'Company', value: lead.company }] : []),
        ...(lead.phone ? [{ label: 'Phone', value: lead.phone }] : []),
        ...(lead.email ? [{ label: 'Email', value: lead.email }] : []),
      ],
    }),
  });
  res.json({ ok: true });
});

const ogImgCache = new Map();
r.get('/og-image', async (req, res) => {
  try {
    const raw = String(req.query.src || '').trim();
    if (!raw.startsWith('/uploads/')) return res.status(400).send('Invalid image path');
    const rel = raw.replace(/^\/uploads\/+/, '');
    const root = path.resolve(UPLOAD_DIR);
    const resolved = path.resolve(root, rel);
    if (!resolved.startsWith(root + path.sep) || !fs.existsSync(resolved)) {
      return res.status(404).send('Not found');
    }
    let buf = ogImgCache.get(resolved);
    if (!buf) {
      buf = await sharp(resolved)
        .resize(1200, 630, { fit: 'contain', background: { r: 250, g: 248, b: 248, alpha: 1 } })
        .jpeg({ quality: 84, mozjpeg: true })
        .toBuffer();
      if (ogImgCache.size >= 40) {
        const firstKey = ogImgCache.keys().next().value;
        if (firstKey) ogImgCache.delete(firstKey);
      }
      ogImgCache.set(resolved, buf);
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=86400');
    res.send(buf);
  } catch {
    res.status(500).send('Image error');
  }
});

export default r;
