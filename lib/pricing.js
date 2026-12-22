// Shared pricing logic. The storefront has an identical copy (website/lib/pricing.js) and the
// Flutter app a port (app/lib/src/core.dart) for live previews. The server always recomputes
// every price through lib/commerce.js before saving an order.

export const toPaise = (n) => Math.round((Number(n) || 0) * 100);
export const fromPaise = (p) => Math.round(Number(p) || 0) / 100;
export const round2 = (n) => fromPaise(toPaise(n));

// The variation (own price, stock, photo) that fits the chosen options; the most exact one wins.
export function findVariant(product, selections = {}, mode = 'print') {
  let best = null;
  for (const v of product.variants || []) {
    const names = Object.keys(v.match || {});
    const fits = names.length > 0 && names.every((name) => {
      const opt = (product.options || []).find((o) => o.name === name);
      if (!opt || (mode === 'blank' && opt.printOnly)) return false;
      const chosen = opt.values.find((x) => x.label === selections?.[name]) || opt.values[0];
      return chosen?.label === v.match[name];
    });
    if (fits && (!best || names.length > Object.keys(best.match).length)) best = v;
  }
  return best;
}

// mode: 'print' (custom printed, default) or 'blank' (unprinted wholesale stock).
// Blank orders use the product's blank tiers and skip options marked printOnly.
export function unitPrice(product, qty, selections = {}, mode = 'print') {
  const blank = mode === 'blank' && product.blankTiers?.length;
  const list = blank ? product.blankTiers : product.tiers || [];
  const tiers = [...list].sort((a, b) => b.min - a.min);
  const tier = tiers.find((t) => qty >= t.min) || tiers[tiers.length - 1] || { price: 0 };
  let unit = Number(tier.price) || 0;
  // A variation's price is for the smallest quantity; bulk and reseller tiers keep the same percentage off.
  const own = blank ? null : findVariant(product, selections);
  const priced = Number(own?.price) > 0;
  if (priced) {
    const first = [...(product.retailTiers?.length ? product.retailTiers : product.tiers || [])].sort((a, b) => a.min - b.min)[0];
    unit = Number(first?.price) > 0 ? (unit * Number(own.price)) / Number(first.price) : Number(own.price);
  }
  for (const opt of product.options || []) {
    if (blank && opt.printOnly) continue;
    if (priced && own.match[opt.name]) continue; // already inside the variation's price
    const v = opt.values.find((x) => x.label === selections[opt.name]) || opt.values[0];
    if (v) unit += Number(v.add) || 0;
  }
  return round2(Math.max(0, unit));
}

export const minQtyFor = (product, mode = 'print') => {
  const list = mode === 'blank' && product.blankTiers?.length ? product.blankTiers : product.tiers || [];
  return list.length ? Math.min(...list.map((t) => t.min)) : 1;
};

export function normaliseSelections(product, selections = {}, mode = 'print') {
  const out = {};
  for (const opt of product.options || []) {
    if (mode === 'blank' && opt.printOnly) continue;
    const v = opt.values.find((x) => x.label === selections[opt.name]) || opt.values[0];
    if (v) out[opt.name] = v.label;
  }
  return out;
}

// Price list a given customer sees. Resellers get the product's own reseller tiers,
// or the retail tiers minus the store-wide reseller discount. Blank tiers get the same discount.
export function priceView(product, user, settings) {
  const blank = product.blankEnabled && product.blankTiers?.length ? product.blankTiers : [];
  if (user?.accountType !== 'reseller') return { tiers: product.tiers, blankTiers: blank, options: product.options, priceMode: 'retail' };
  const f = 1 - (Number(settings.resellerDiscount) || 0) / 100;
  const cut = (list) => list.map((t) => ({ min: t.min, price: round2(t.price * f) }));
  if (product.resellerTiers?.length) {
    return { tiers: product.resellerTiers, blankTiers: cut(blank), retailBlankTiers: blank, options: product.options, retailTiers: product.tiers, priceMode: 'reseller' };
  }
  return {
    tiers: cut(product.tiers),
    blankTiers: cut(blank),
    retailBlankTiers: blank,
    options: (product.options || []).map((o) => ({ ...o, values: o.values.map((v) => ({ ...v, add: round2(v.add * f) })) })),
    retailTiers: product.tiers,
    priceMode: 'reseller',
  };
}

// Account-level discount applied on the whole order.
export function accountDiscount(user, settings) {
  if (user?.accountType === 'business') return { pct: Number(settings.businessDiscount) || 0, label: 'Business discount' };
  if (user?.accountType === 'reseller') return { pct: Number(user.resellerDiscount) || 0, label: 'Reseller discount' };
  return { pct: 0, label: '' };
}

// Quick client-side estimate for the cart drawer. Checkout always shows the server quote
// (/api/checkout/quote), which adds shipping zones, coupon rules, COD fee and per-product GST.
export function computeTotals({ subtotal, settings, discount = { pct: 0, label: '' }, coupon }) {
  const accountDisc = round2((subtotal * (discount.pct || 0)) / 100);
  let couponDiscount = 0;
  if (coupon && subtotal >= (coupon.minOrder || 0) && coupon.type !== 'freeship') {
    couponDiscount = coupon.type === 'percent' ? (subtotal * coupon.value) / 100 : coupon.value;
    if (coupon.maxDiscount) couponDiscount = Math.min(couponDiscount, coupon.maxDiscount);
  }
  couponDiscount = round2(Math.max(0, Math.min(couponDiscount, subtotal - accountDisc)));
  const taxable = Math.max(0, subtotal - accountDisc - couponDiscount);
  const shipping = subtotal === 0 || taxable >= settings.freeShippingAbove || coupon?.type === 'freeship' ? 0 : Number(settings.shippingFee) || 0;
  const gst = round2(((taxable + shipping) * (Number(settings.gstRate) || 0)) / 100);
  const total = Math.round(taxable + shipping + gst);
  return {
    subtotal: round2(subtotal),
    accountDiscount: accountDisc,
    accountDiscountLabel: accountDisc > 0 ? discount.label : '',
    businessDiscount: accountDisc,
    couponDiscount, shipping, gst, total,
  };
}
