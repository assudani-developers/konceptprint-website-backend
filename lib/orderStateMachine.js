import { toPaise, fromPaise } from './pricing.js';

export const ORDER_STATUSES = [
  'placed',
  'confirmed',
  'designing',
  'printing',
  'shipped',
  'delivered',
  'return_requested',
  'rto_initiated',
  'returned',
  'cancelled',
];

export const ORDER_TRANSITIONS = {
  placed: ['confirmed', 'cancelled'],
  confirmed: ['designing', 'printing', 'shipped', 'cancelled'],
  designing: ['printing', 'confirmed', 'cancelled'],
  printing: ['shipped', 'cancelled'],
  shipped: ['delivered', 'rto_initiated', 'returned'],
  delivered: ['return_requested'],
  return_requested: ['returned', 'delivered'],
  rto_initiated: ['returned'],
  cancelled: [],
  returned: [],
};

export function canTransitionOrderStatus(fromStatus, toStatus) {
  const from = String(fromStatus || 'placed').toLowerCase();
  const to = String(toStatus || '').toLowerCase();
  if (!ORDER_STATUSES.includes(to)) return false;
  if (from === to) return true;
  const allowed = ORDER_TRANSITIONS[from] || [];
  return allowed.includes(to);
}

export function assertOrderTransition(fromStatus, toStatus) {
  if (!canTransitionOrderStatus(fromStatus, toStatus)) {
    const err = new Error(`Invalid order state transition: "${fromStatus}" -> "${toStatus}" is not allowed.`);
    err.status = 409;
    throw err;
  }
}

/**
 * Computes exact refund for full or partial item returns using integer paise math,
 * automatically clawing back flat/minOrder coupons when kept items drop below the coupon threshold.
 */
export function calculatePartialRefund({ order, returnItems = [] }) {
  const items = Array.isArray(order?.items) ? order.items : [];
  if (!items.length) {
    return { grossReturn: 0, couponClawback: 0, gstAdjustment: 0, refundablePaise: 0, refundableAmount: 0 };
  }

  let grossReturnPaise = 0;
  let remainingSubtotalPaise = 0;
  const mapReturn = new Map();
  for (const r of returnItems) {
    if (!r?.productId) continue;
    const prev = mapReturn.get(r.productId) || 0;
    mapReturn.set(r.productId, prev + Math.max(0, Math.floor(Number(r.qty) || 0)));
  }

  for (const line of items) {
    const retQty = Math.min(line.qty || 0, mapReturn.get(line.productId) || 0);
    if (retQty > 0) mapReturn.set(line.productId, (mapReturn.get(line.productId) || 0) - retQty);
    const keptQty = Math.max(0, (line.qty || 0) - retQty);
    const lineTotalPaise = toPaise(line.total);
    const unitEffectivePaise = line.qty > 0 ? Math.round(lineTotalPaise / line.qty) : 0;
    grossReturnPaise += unitEffectivePaise * retQty;
    remainingSubtotalPaise += unitEffectivePaise * keptQty;
  }

  const origSubtotalPaise = Math.max(1, toPaise(order.subtotal));
  const origCouponPaise = toPaise(order.couponDiscount);
  const couponMeta = order.couponMeta || null;

  let couponClawbackPaise = 0;
  if (origCouponPaise > 0 && grossReturnPaise > 0) {
    const minOrderPaise = couponMeta ? toPaise(couponMeta.minOrder || 0) : 0;
    if (remainingSubtotalPaise <= 0 || (minOrderPaise > 0 && remainingSubtotalPaise < minOrderPaise)) {
      // Customer's kept balance disqualified the minimum spend coupon -> recover full coupon benefit
      couponClawbackPaise = origCouponPaise;
    } else {
      // Proportional discount share on returned items so we never refund uncharged discount rupees
      couponClawbackPaise = Math.round((origCouponPaise * grossReturnPaise) / origSubtotalPaise);
    }
  }

  // Factor proportional account/prepaid discount and non-inclusive GST on returned goods
  const otherDiscPaise = toPaise(order.accountDiscount || order.businessDiscount || 0) + toPaise(order.prepaidDiscount || 0);
  const otherSharePaise = Math.round((otherDiscPaise * grossReturnPaise) / origSubtotalPaise);
  const origMerchNetPaise = Math.max(1, origSubtotalPaise - origCouponPaise - otherDiscPaise);
  const origGstPaise = Math.max(0, toPaise(order.gst) - toPaise(order.gstIncluded));
  const retNetBeforeClawback = Math.max(0, grossReturnPaise - couponClawbackPaise - otherSharePaise);
  const gstSharePaise = Math.round((origGstPaise * Math.max(0, grossReturnPaise - otherSharePaise)) / origMerchNetPaise);

  const alreadyPaidPaise = toPaise(order.amountPaid);
  const alreadyRefundedPaise = toPaise(order.amountRefunded);
  const maxRefundablePaise = Math.max(0, alreadyPaidPaise - alreadyRefundedPaise);

  const rawRefundPaise = Math.max(0, retNetBeforeClawback + gstSharePaise);
  const refundablePaise = Math.min(maxRefundablePaise, rawRefundPaise);

  return {
    grossReturn: fromPaise(grossReturnPaise),
    couponClawback: fromPaise(couponClawbackPaise),
    gstAdjustment: fromPaise(gstSharePaise),
    refundablePaise,
    refundableAmount: fromPaise(refundablePaise),
  };
}
