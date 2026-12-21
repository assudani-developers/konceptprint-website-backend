// Cart → priced lines → totals. The only place order money is calculated:
// checkout quotes, order placement and admin manual orders all go through buildQuote().
import { col, findById, getSettings } from './db.js';
import { unitPrice, normaliseSelections, accountDiscount, priceView, round2, minQtyFor, toPaise, fromPaise } from './pricing.js';
import { phonepeConfigured, phonepeTestMode } from './phonepe.js';
import { razorpayOffered } from './razorpay.js';

const s = (v) => (typeof v === 'string' ? v.trim() : '');

// ---------- Lines ----------
export function priceLines(items, user, settings = getSettings()) {
  if (!Array.isArray(items) || !items.length) return { error: 'Your cart is empty.' };
  const lines = [];
  const need = {};
  for (const it of items.slice(0, 50)) {
    const p = findById('products', String(it.productId || ''));
    if (!p || !p.active) return { error: 'A product in your cart is no longer available.' };
    const mode = it.mode === 'blank' && settings.wholesaleEnabled !== false && p.blankEnabled && p.blankTiers?.length ? 'blank' : 'print';
    const priced = { ...p, ...priceView(p, user, settings) };
    const qty = Math.max(1, Math.floor(Number(it.qty) || 0));
    const minQty = minQtyFor(priced, mode);
    if (qty < minQty) return { error: `Minimum quantity for ${p.name}${mode === 'blank' ? ' (blank)' : ''} is ${minQty}.` };
    need[p.id] = (need[p.id] || 0) + qty;
    if (p.trackStock && need[p.id] > p.stock) return { error: `Only ${Math.max(0, p.stock)} ${p.unitLabel || 'pcs'} of ${p.name} left in stock.` };
    let sizes = null;
    if (p.sizes?.length && it.sizes && typeof it.sizes === 'object') {
      sizes = Object.fromEntries(p.sizes.map((z) => [z, Math.max(0, Math.floor(Number(it.sizes[z]) || 0))]).filter(([, n]) => n > 0));
      const sum = Object.values(sizes).reduce((a, n) => a + n, 0);
      if (sum && sum !== qty) return { error: `Size breakdown for ${p.name} adds up to ${sum}, but quantity is ${qty}.` };
      if (!sum) sizes = null;
    }
    const selections = normaliseSelections(p, it.selections, mode);
    // Personalisation fields the product asks for (name to print, message, date…).
    const custom = {};
    let extra = 0;
    for (const f of p.customFields || []) {
      const v = s(it.custom?.[f.key]).slice(0, f.maxLength || 500);
      if (!v) {
        if (f.required && mode !== 'blank') return { error: `Please fill "${f.label}" for ${p.name}.` };
        continue;
      }
      if (f.type === 'select' && f.options?.length && !f.options.includes(v)) return { error: `Please choose a valid "${f.label}" for ${p.name}.` };
      custom[f.key] = { label: f.label, value: v };
      extra += (Number(f.add) || 0) + (f.type === 'select' ? Number(f.prices?.[v]) || 0 : 0);
    }
    const unit = round2(unitPrice(priced, qty, selections, mode) + extra);
    const art = it.artwork || {};
    lines.push({
      productId: p.id, sku: p.sku || '', name: p.name, slug: p.slug, art: p.art, tint: p.tint, image: p.images?.[0] || '',
      categoryId: p.categoryId, mode, qty, unitLabel: p.unitLabel || 'pcs', selections, sizes, ...(Object.keys(custom).length ? { custom } : {}), unit, total: round2(unit * qty),
      priceMode: priced.priceMode, hsn: p.hsn || settings.defaultHsn || '4911',
      gstRate: p.gstRate != null && p.gstRate !== '' ? Number(p.gstRate) : Number(settings.gstRate) || 0,
      ...(p.taxInclusive ? { taxInclusive: true } : {}),
      artwork: mode === 'blank'
        ? { type: 'none', notes: s(art.notes).slice(0, 1000) }
        : {
            type: ['upload', 'design-help', 'later'].includes(art.type) ? art.type : 'later',
            fileUrl: s(art.fileUrl), fileName: s(art.fileName), notes: s(art.notes).slice(0, 1000), voiceUrl: s(art.voiceUrl),
          },
    });
  }
  return { lines };
}

// ---------- Coupons ----------
export const findCoupon = (code) => col('coupons').find((c) => c.code === String(code || '').trim().toUpperCase());

export function checkCoupon(c, { user, email, lines, subtotal }) {
  if (!c || !c.active) return { error: 'This coupon is not valid.' };
  const now = Date.now();
  if (c.startsAt && new Date(c.startsAt).getTime() > now) return { error: 'This coupon is not active yet.' };
  if (c.expiresAt && new Date(`${c.expiresAt}`.length <= 10 ? `${c.expiresAt}T23:59:59` : c.expiresAt).getTime() < now) return { error: 'This coupon has expired.' };
  const placed = col('orders').filter((o) => o.couponCode === c.code && o.status !== 'cancelled');
  if (c.usageLimit && placed.length >= c.usageLimit) return { error: 'This coupon has reached its usage limit.' };
  const who = (o) => (user && o.userId === user.id) || (email && o.address?.email === email);
  if (c.perCustomerLimit && (user || email) && placed.filter(who).length >= c.perCustomerLimit) return { error: 'You have already used this coupon.' };
  if (c.firstOrderOnly && (user || email) && col('orders').some((o) => who(o) && o.status !== 'cancelled')) return { error: 'This coupon is only for your first order.' };
  if (c.accountTypes?.length && !c.accountTypes.includes(user?.accountType || 'personal')) return { error: 'This coupon is not available for your account type.' };
  const eligible = (lines || []).filter((l) =>
    c.appliesTo === 'products' ? (c.productIds || []).includes(l.productId) : c.appliesTo === 'categories' ? (c.categoryIds || []).includes(l.categoryId) : true);
  const base = eligible.reduce((a, l) => a + l.total, 0);
  if (!eligible.length) return { error: 'This coupon does not apply to the items in your cart.' };
  if (subtotal < (c.minOrder || 0)) return { error: `Add items worth ₹${c.minOrder} or more to use ${c.code}.` };
  return { ok: true, base };
}

// ---------- Shipping ----------
export function shippingZone(state, settings = getSettings()) {
  const zones = settings.shippingZones || [];
  const st = s(state).toLowerCase();
  return zones.find((z) => st && (z.states || []).some((x) => x.toLowerCase() === st))
    || zones.find((z) => !(z.states || []).length)
    || { name: 'Standard', fee: Number(settings.shippingFee) || 0, freeAbove: Number(settings.freeShippingAbove) || 0, days: '' };
}

// ---------- Payment options ----------
export function paymentOptions({ total, user, settings = getSettings() }) {
  const ppOn = phonepeConfigured();
  const rzpOn = razorpayOffered();
  const online = ppOn || rzpOn;
  const codMax = Number(settings.codMaxOrder) || 0;
  const cod = settings.codEnabled !== false && (!codMax || total <= codMax);
  return {
    phonepe: { enabled: ppOn, ...(ppOn && phonepeTestMode() ? { test: true } : {}), discountPct: Number(settings.prepaidDiscountPct) || 0 },
    razorpay: { enabled: rzpOn, discountPct: Number(settings.prepaidDiscountPct) || 0 },
    upi: { enabled: settings.payAfterProof !== false },
    cod: {
      enabled: cod,
      reason: settings.codEnabled === false ? 'Cash on delivery is not available.' : !cod ? `Cash on delivery is available on orders up to ₹${codMax}.` : '',
      fee: Number(settings.codFee) || 0,
      advancePct: online ? Number(settings.codAdvancePct) || 0 : 0,
    },
    credit: { enabled: !!user?.creditAllowed, days: Number(user?.creditDays) || 30 },
  };
}

// ---------- Quote ----------
export function buildQuote({ items, user, email = '', couponCode, paymentMethod = 'cod', state = '' }) {
  const settings = getSettings();
  const { lines, error } = priceLines(items, user, settings);
  if (error) return { error };
  const subtotalPaise = lines.reduce((a, l) => a + toPaise(l.total), 0);
  const subtotal = fromPaise(subtotalPaise);
  const acc = accountDiscount(user, settings);
  const accountDiscPaise = Math.round((subtotalPaise * (acc.pct || 0)) / 100);
  const accountDisc = fromPaise(accountDiscPaise);

  let coupon = null;
  let couponError = '';
  let couponDiscPaise = 0;
  let freeShip = false;
  if (couponCode) {
    if (settings.couponsEnabled === false) couponError = 'Promo codes are currently paused.';
    else {
      const c = findCoupon(couponCode);
      const chk = checkCoupon(c, { user, email: s(email).toLowerCase(), lines, subtotal });
      if (chk.error) couponError = chk.error;
      else {
        coupon = c;
        if (c.type === 'freeship') freeShip = true;
        else {
          const basePaise = toPaise(chk.base);
          const share = subtotalPaise ? basePaise / subtotalPaise : 0;
          const rawCouponPaise = c.type === 'percent'
            ? Math.round((basePaise * (1 - (acc.pct || 0) / 100) * (Number(c.value) || 0)) / 100)
            : toPaise(c.value);
          const cappedMax = c.maxDiscount ? Math.min(rawCouponPaise, toPaise(c.maxDiscount)) : rawCouponPaise;
          const maxAllowed = Math.round((subtotalPaise - accountDiscPaise) * (share || 1));
          couponDiscPaise = Math.max(0, Math.min(cappedMax, maxAllowed));
        }
      }
    }
  }

  const afterDiscPaise = Math.max(0, subtotalPaise - accountDiscPaise - couponDiscPaise);
  const couponDiscount = fromPaise(couponDiscPaise);
  const onlinePay = paymentMethod === 'phonepe' || paymentMethod === 'razorpay';
  const prepaidPct = onlinePay && (phonepeConfigured() || razorpayOffered()) ? Number(settings.prepaidDiscountPct) || 0 : 0;
  const prepaidDiscPaise = Math.round((afterDiscPaise * prepaidPct) / 100);
  const prepaidDiscount = fromPaise(prepaidDiscPaise);
  const merchPaise = Math.max(0, afterDiscPaise - prepaidDiscPaise);
  const merch = fromPaise(merchPaise);

  const zone = shippingZone(state, settings);
  const shippingPaise = freeShip || subtotalPaise === 0 || (zone.freeAbove && merch >= zone.freeAbove) ? 0 : toPaise(zone.fee);
  const codFeePaise = paymentMethod === 'cod' ? toPaise(settings.codFee) : 0;
  const shipping = fromPaise(shippingPaise);
  const codFee = fromPaise(codFeePaise);

  // GST per line in integer paise (after spreading discounts proportionally), plus CGST+SGST vs IGST split.
  const ratio = subtotalPaise ? merchPaise / subtotalPaise : 0;
  let gstPaise = 0;
  let gstInclPaise = 0;
  for (const l of lines) {
    const amountPaise = Math.round(toPaise(l.total) * ratio);
    if (l.taxInclusive) {
      const taxablePaise = Math.round(amountPaise / (1 + l.gstRate / 100));
      const lineGstPaise = amountPaise - taxablePaise;
      l.taxable = fromPaise(taxablePaise);
      l.gst = fromPaise(lineGstPaise);
      gstInclPaise += lineGstPaise;
      gstPaise += lineGstPaise;
    } else {
      const lineGstPaise = Math.round((amountPaise * l.gstRate) / 100);
      l.taxable = fromPaise(amountPaise);
      l.gst = fromPaise(lineGstPaise);
      gstPaise += lineGstPaise;
    }
  }
  const chargesGstPaise = Math.round(((shippingPaise + codFeePaise) * (Number(settings.gstRate) || 0)) / 100);
  gstPaise += chargesGstPaise;
  const gst = fromPaise(gstPaise);
  const gstIncluded = fromPaise(gstInclPaise);

  const storeState = s(settings.storeState || 'Rajasthan') || 'Rajasthan';
  const buyerState = s(state || storeState) || storeState;
  const isIntra = buyerState.toLowerCase() === storeState.toLowerCase();
  const cgstPaise = isIntra ? Math.floor(gstPaise / 2) : 0;
  const sgstPaise = isIntra ? gstPaise - cgstPaise : 0;
  const igstPaise = isIntra ? 0 : gstPaise;
  const taxSplit = {
    type: isIntra ? 'INTRA' : 'INTER',
    storeState,
    buyerState,
    cgst: fromPaise(cgstPaise),
    sgst: fromPaise(sgstPaise),
    igst: fromPaise(igstPaise),
  };

  // Final total rounded cleanly to integer rupee paise (or nearest whole rupee when no sub-rupee paisa drift)
  const exactTotalPaise = merchPaise + shippingPaise + codFeePaise + gstPaise - gstInclPaise;
  const total = fromPaise(exactTotalPaise);

  const totals = {
    subtotal,
    accountDiscount: accountDisc,
    accountDiscountLabel: accountDisc > 0 ? acc.label : '',
    businessDiscount: accountDisc,
    couponDiscount,
    prepaidDiscount,
    shipping,
    codFee,
    gst,
    gstIncluded,
    taxSplit,
    total,
    totalPaise: exactTotalPaise,
  };
  return {
    lines,
    totals,
    coupon: coupon ? { code: coupon.code, type: coupon.type, value: coupon.value, minOrder: coupon.minOrder || 0, maxDiscount: coupon.maxDiscount || 0, freeShip } : null,
    couponError,
    shippingZone: { name: zone.name, days: zone.days || '', freeAbove: zone.freeAbove || 0, fee: Number(zone.fee) || 0 },
    payment: paymentOptions({ total, user, settings }),
  };
}

// ---------- Invoice numbers (sequential per Indian financial year, as GST rules expect) ----------
export function financialYear(d = new Date()) {
  const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
  return `${String(y).slice(2)}-${String(y + 1).slice(2)}`;
}
