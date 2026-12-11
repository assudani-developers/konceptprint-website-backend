import { DEFAULT_SETTINGS, buildSeed } from '../data/seed.js';
import { CATEGORY_IMAGES, HOME, PAGES, PRODUCT_IMAGES } from '../data/content.js';
import { createPgStore, uid, code, slugify } from './infra/pgAdapter.js';

function migrateState(state) {
  let changed = false;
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
