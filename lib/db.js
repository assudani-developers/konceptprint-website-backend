import { DEFAULT_SETTINGS, buildSeed, withWholesale } from '../data/seed.js';
import { GIFT_CATEGORIES, GIFT_PRODUCTS, KK_IMAGE_MAP } from '../data/giftCatalog.js';
import { CATEGORY_IMAGES, HOME, PAGES, PRODUCT_IMAGES } from '../data/content.js';
import { createPgStore, uid, code, slugify } from './infra/pgAdapter.js';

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
    'stockMoves', 'reviews', 'resets', 'payments', 'carts', 'traffic', 'audit',
    'waContacts', 'waLists', 'waMessages', 'waCampaigns', 'waTemplates', 'waMedia', 'waWebhookLogs',
  ]) {
    if (!state[c]) { state[c] = []; changed = true; }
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
  loadDb,
  resetWithSeed,
  withTransaction,
  atomicStockDelta,
  runIdempotent,
  flush,
  close,
  col,
  getSettings,
  setSettings,
  getRoot,
  patchRoot,
  findById,
  insert,
  update,
  remove,
  save,
  getSnapshot,
  upsertRowDirect,
} = store;

export { uid, code, slugify };
