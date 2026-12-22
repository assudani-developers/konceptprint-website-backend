import { DEFAULT_SETTINGS, buildSeed, withWholesale } from '../data/seed.js';
import { GIFT_CATEGORIES, GIFT_PRODUCTS, KK_IMAGE_MAP } from '../data/giftCatalog.js';
import { CATEGORY_IMAGES, HOME, PAGES, PRODUCT_IMAGES } from '../data/content.js';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { createPgStore, cursorPaginate, uid, code, slugify } from './infra/pgAdapter.js';

// Full konceptkart.com catalogue (684 products, photos in uploads/kk). Loaded once by a migration below.
const KK_FILE = fileURLToPath(new URL('../data/konceptkartCatalog.json', import.meta.url));
const loadKk = () => (fs.existsSync(KK_FILE) ? JSON.parse(fs.readFileSync(KK_FILE, 'utf8')) : null);
// Options the first import left out: photo uploads, dates, messages, gift wrap, all charm numbers. By konceptkart slug.
const KK_FIELDS_FILE = fileURLToPath(new URL('../data/konceptkartFields.json', import.meta.url));

const CATALOGUES = [
  ['Corporate gifts: master catalogue 2025-26', 'Master-Catalogue-2025-2026-March_compressed-1'],
  ['Carbon-Ni solids T-shirts', 'CARBON-NI-SOLIDS_T-SHIRTS'], ['Carbon-Ni tipping T-shirts', 'CARBON-NI-TIPPING_T-SHIRTS'],
  ['Forest Club T-shirts', 'FOREST-CLUB_T-SHIRTS'], ['High-O2 Spirit T-shirts', 'HIGH-O2-SPIRIT_T-SHIRTS'],
  ['Magic solids T-shirts', 'MAGIC-SOLIDS_T-SHIRTS'], ['Matte regular T-shirts', 'MATTE-REGULAR_T-SHIRTS'],
  ['Ruffty sports T-shirts', 'RUFFTY-SPORTS_T-SHIRTS'], ['Ruffty tipping T-shirts', 'RUFFTY-TIPPING_T-SHIRTS'],
].map(([title, file]) => ({ title, url: `https://konceptkart.com/wp-content/uploads/2025/03/${file}.pdf` }));

// One-time data migrations. Each runs once per database; its id is stored in settings.migrations,
// so anything the admin later edits or deletes is never re-added.
const MIGRATIONS = {
  'gift-catalog-2026-12': (state) => {
    const now = new Date().toISOString();
    state.categories ||= [];
    state.products ||= [];
    let order = state.categories.reduce((m, c) => Math.max(m, Number(c.order) || 0), -1) + 1;
    for (const c of GIFT_CATEGORIES) {
      if (state.categories.some((x) => x.id === c.id || x.slug === c.slug)) continue;
      state.categories.push({ ...c, order: order++, active: true, createdAt: now });
    }
    let n = state.products.length;
    for (const p of GIFT_PRODUCTS) {
      if (state.products.some((x) => x.id === p.id || x.slug === p.slug)) continue;
      if (!state.categories.some((c) => c.id === p.categoryId)) continue;
      n += 1;
      state.products.push(withWholesale({ ...p, sku: `KP-${String(n).padStart(3, '0')}`, createdAt: now }));
    }
  },
  // Point gift photos at the copies on this server instead of konceptkart.com.
  'gift-images-local-2026-12': (state) => {
    const local = (u) => KK_IMAGE_MAP[u] || u;
    for (const c of state.categories || []) if (c.image) c.image = local(c.image);
    for (const p of state.products || []) if (Array.isArray(p.images)) p.images = p.images.map(local);
  },
  // Gift categories first in the category circles and menus.
  'gift-categories-first-2026-12': (state) => {
    const first = ['cat-personalised', 'cat-hampers'];
    const rest = (state.categories || []).filter((c) => !first.includes(c.id)).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const ordered = [...first.map((id) => (state.categories || []).find((c) => c.id === id)).filter(Boolean), ...rest];
    ordered.forEach((c, i) => { c.order = i; });
  },
  // Ensure public storefront copy uses original Koncept Print wording.
  'koncept-copy-2026-12': (state) => {
    const clean = (v) => (typeof v === 'string' ? v.replace(/showkase/gi, 'client proposal') : v);
    if (state.settings?.home) {
      for (const k of ['showkaseEyebrow', 'showkaseTitle', 'showkaseText', 'showkasePrimaryLabel']) {
        if (state.settings.home[k]) state.settings.home[k] = clean(state.settings.home[k]);
      }
      if (state.settings.home.showkasePrimaryLabel === 'Request Showcase Link') {
        state.settings.home.showkasePrimaryLabel = 'Request Proposal Link';
      }
    }
    if (state.whatsapp?.welcomeReply) state.whatsapp.welcomeReply = clean(state.whatsapp.welcomeReply);
  },
  // Every konceptkart.com product and category, as listed there (names, prices, MRP, options, photos, text).
  // The 19 hand-picked gift products added earlier are hidden (not deleted) because the full catalogue replaces them.
  'konceptkart-full-catalog-2026-12': (state) => {
    const kk = loadKk();
    if (!kk) return;
    const now = new Date().toISOString();
    state.categories ||= [];
    state.products ||= [];
    let order = state.categories.reduce((m, c) => Math.max(m, Number(c.order) || 0), -1) + 1;
    const slugTaken = (list, slug, id) => list.some((x) => x.slug === slug && x.id !== id);
    for (const c of kk.categories) {
      if (state.categories.some((x) => x.id === c.id)) continue;
      const slug = slugTaken(state.categories, c.slug, c.id) ? `${c.slug}-gifts` : c.slug;
      state.categories.push({ ...c, slug, order: order++, active: true, createdAt: now, updatedAt: now });
    }
    let n = state.products.length;
    for (const p of kk.products) {
      if (state.products.some((x) => x.id === p.id)) continue;
      if (!state.categories.some((c) => c.id === p.categoryId)) continue;
      n += 1;
      const slug = slugTaken(state.products, p.slug, p.id) ? `${p.slug}-kk` : p.slug;
      state.products.push({ blankTiers: [], resellerTiers: [], ...p, slug, sku: p.sku || `KP-${String(n).padStart(4, '0')}`, createdAt: now, updatedAt: now });
    }
    for (const p of state.products) if (p.id.startsWith('p-kk-')) p.active = false;
  },
  // Add data-safety & account-deletion legal pages for full DPDP / store compliance.
  'legal-play-dpdp-pages-2026-12': (state) => {
    const now = new Date().toISOString();
    state.pages ||= [];
    let order = state.pages.reduce((m, p) => Math.max(m, Number(p.order) || 0), -1) + 1;
    for (const pg of PAGES) {
      if (pg.slug === 'privacy-policy') {
        const existing = state.pages.find((x) => x.slug === 'privacy-policy');
        if (existing && !existing.adminEdited) {
          existing.body = pg.body;
          existing.updatedAt = now;
        }
        continue;
      }
      if (!state.pages.some((x) => x.slug === pg.slug || x.id === pg.id)) {
        state.pages.push({ ...pg, order: order++, createdAt: now, updatedAt: now });
      }
    }
    state.settings ||= {};
    state.settings.policyUpdated = '2026-12-14';
  },
  'cookie-consent-text-2026-12': (state) => {
    // Only our own old sentences are swapped, so anything the owner wrote in the admin stays.
    const swap = (slug, from, to) => {
      const page = (state.pages || []).find((x) => x.slug === slug);
      const fresh = PAGES.find((x) => x.slug === slug)?.body || '';
      const cut = (body, a, b) => { const i = body.indexOf(a); const k = i < 0 ? -1 : body.indexOf(b, i); return k < 0 ? null : [i, k + b.length]; };
      const at = page && cut(String(page.body || ''), from[0], from[1]);
      const src = cut(fresh, to[0], to[1]);
      if (!at || !src) return;
      page.body = page.body.slice(0, at[0]) + fresh.slice(src[0], src[1]) + page.body.slice(at[1]);
      page.updatedAt = new Date().toISOString();
    };
    swap('cookie-policy', ['- **Analytics:** to count visits', 'We do not use advertising cookies or sell browsing data.'], ['- **Our own visit counter:**', 'We do not sell browsing data.']);
    swap('cookie-policy', ['You can clear or block cookies in your browser settings.', 'empty your cart.'], ['Choose **Cookie settings**', 'empty your cart.']);
    swap('privacy-policy', ['remember your cart and understand site usage. See our', 'See our'], ['remember your cart and understand site usage.', 'See our']);
    state.settings ||= {};
    state.settings.policyUpdated = '2026-12-21';
  },
  // Only adds: a field the product already has stays as the admin left it.
  'konceptkart-options-2026-12-22': (state) => {
    state.settings ||= {};
    state.settings.catalogues ||= CATALOGUES;
    state.settings.deliveryMetro ||= '4–5 days';
    state.settings.deliveryOther ||= '6–7 days';
    if (!fs.existsSync(KK_FIELDS_FILE)) return;
    const all = JSON.parse(fs.readFileSync(KK_FIELDS_FILE, 'utf8'));
    const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
    const now = new Date().toISOString();
    for (const p of state.products || []) {
      const src = p.source === 'konceptkart' && (all[p.slug] || all[String(p.slug).replace(/-kk$/, '')]);
      if (!src) continue;
      const fields = [...(p.customFields || [])];
      for (const f of src.fields || []) {
        const at = fields.findIndex((x) => same(x.label, f.label));
        if (at >= 0) {
          const old = fields[at];
          // The first import kept only 30 choices of a list and lost the "must fill" mark.
          const cut = f.type === 'select' && old.options?.length === 30 && f.options.length > 30 && old.options.every((o, i) => o === f.options[i]);
          fields[at] = { ...old, required: old.required || f.required, ...(cut ? { options: f.options } : {}) };
          continue;
        }
        let key = slugify(f.label).slice(0, 60) || 'field';
        while (fields.some((x) => x.key === key)) key += '-2';
        const row = { key, label: f.label, type: f.type, required: !!f.required, placeholder: '', maxLength: f.maxLength || 0, options: f.options || [], prices: f.prices || {}, add: 0, ...(f.default ? { default: f.default } : {}), ...(f.count ? { count: f.count } : {}) };
        const wrap = fields.findIndex((x) => /gift wrap/i.test(x.label));
        if (wrap >= 0) fields.splice(wrap, 0, row); else fields.push(row);
      }
      p.customFields = fields;
      if (src.includes) p.highlights = [...new Set([...(p.highlights || []), ...src.includes.map((x) => `Includes ${x.replace(/ X (\d+)$/i, ' × $1')}`)])];
      if (src.reel) p.reelUrl ||= src.reel;
      p.updatedAt = now;
    }
  },
  // The store's own WhatsApp number and gift wrap, as on konceptkart.com. Both can be changed in the admin.
  'store-options-2026-12': (state) => {
    state.settings.whatsapp ||= '919033016629';
    const now = new Date().toISOString();
    for (const p of state.products || []) {
      if (p.source !== 'konceptkart' || (p.customFields || []).some((f) => /gift wrap/i.test(f.label))) continue;
      p.customFields = [...(p.customFields || []), { key: 'add-a-gift-wrap-to-see-them-smile', label: 'Add a Gift Wrap to See Them Smile?', type: 'select', required: true, placeholder: '', maxLength: 0, options: ['No', 'Yes'], prices: { Yes: 50 }, add: 0, default: 'No' }];
      p.updatedAt = now;
    }
  },
};

export function migrateState(state) {
  let changed = false;
  state.settings ||= {};
  const done = new Set(state.settings.migrations || []);
  for (const [id, run] of Object.entries(MIGRATIONS)) {
    if (done.has(id)) continue;
    run(state);
    done.add(id);
    changed = true;
  }
  state.settings.migrations = [...done];
  for (const c of [
    'users', 'orders', 'quotes', 'showcases', 'coupons', 'leads', 'activities',
    'stockMoves', 'reviews', 'resets', 'payments', 'paymentLogs', 'walletTx', 'carts', 'deviceStates', 'emailCampaigns', 'traffic', 'audit', 'mediaAssets',
    'waContacts', 'waLists', 'waMessages', 'waCampaigns', 'waTemplates', 'waMedia', 'waWebhookLogs',
  ]) {
    if (!state[c]) state[c] = [];
  }
  state.whatsapp ||= {};
  state.settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
  state.settings.home = { ...HOME, ...(state.settings.home || {}) };
  if (!state.pages || !state.pages.length) {
    const now = new Date().toISOString();
    state.pages = PAGES.map((pg, i) => ({ ...pg, order: i, createdAt: now, updatedAt: now }));
    changed = true;
  }
  for (const c of state.categories || []) if (!c.image && CATEGORY_IMAGES[c.id]) { c.image = CATEGORY_IMAGES[c.id]; changed = true; }
  for (const a of state.admins || []) if (!a.role) { a.role = 'owner'; changed = true; }
  for (const o of state.orders || []) {
    if (o.amountPaid === undefined) {
      Object.assign(o, {
        amountPaid: o.paymentStatus === 'paid' ? o.total : 0,
        amountDue: o.paymentStatus === 'paid' ? 0 : o.total,
      });
      changed = true;
    }
  }
  for (const p of state.products || []) {
    if (p.trackStock === undefined) { Object.assign(p, { trackStock: false, stock: 0, lowStock: 0 }); changed = true; }
    p.sizes ||= [];
    p.blankTiers ||= [];
    if (!p.images?.length && PRODUCT_IMAGES[p.id]) { p.images = [...PRODUCT_IMAGES[p.id]]; changed = true; }
  }
  return changed;
}

const store = createPgStore({
  serviceName: 'website-backend',
  defaultDbName: 'koncept_website',
  buildInitialSeed: buildSeed,
  migrateState,
});

export const {
  getPool,
  getReadPool,
  queryRead,
  queryWrite,
  getPoolStats,
  loadDb,
  withTransaction,
  writeOutboxEvent,
  drainOutboxBatch,
  getOutboxStats,
  retryFailedOutbox,
  invalidateCollectionCache,
  runIdempotent,
  flush,
  close,
  col,
  getSettings,
  getRoot,
  patchRoot,
  findById,
  save,
  getSnapshot,
  upsertRowDirect,
} = store;

// Every write is announced here, so live updates cannot miss a screen or a route.
let onWrite = null;
export const listenToWrites = (fn) => { onWrite = fn; };
const announce = (name, row, op) => { try { if (row) onWrite?.(name, row, op); } catch {} };

export const { resetWithSeed } = store;
export const insert = (name, doc) => { const row = store.insert(name, doc); announce(name, row, 'insert'); return row; };
export const update = (name, id, patch) => { const row = store.update(name, id, patch); announce(name, row, 'update'); return row; };
export const remove = (name, id) => { const done = store.remove(name, id); if (done) announce(name, { id }, 'remove'); return done; };
export const setSettings = (patch) => { const st = store.setSettings(patch); announce('settings', { id: 'settings', keys: Object.keys(patch || {}) }, 'update'); return st; };
export const atomicStockDelta = async (client, lines, ...rest) => {
  const out = await store.atomicStockDelta(client, lines, ...rest);
  for (const l of lines || []) announce('products', { id: l.productId }, 'update');
  return out;
};

export { cursorPaginate, uid, code, slugify };
