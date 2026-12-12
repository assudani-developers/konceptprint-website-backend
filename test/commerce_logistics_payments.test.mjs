import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { toPaise, fromPaise, round2 } from '../lib/pricing.js';
import { canTransitionOrderStatus, assertOrderTransition, calculatePartialRefund } from '../lib/orderStateMachine.js';
import { verifyRazorpayCheckoutSignature, verifyRazorpayWebhookSignature } from '../lib/razorpay.js';
import { assessCodEligibility, recordCodVelocity } from '../lib/codShield.js';
import { normalizePhoneForMeta, buildMetaUserData } from '../lib/metaCapi.js';
import { checkPincodeServiceability } from '../lib/shiprocket.js';

test('integer paise math avoids floating point drift', () => {
  const sum = fromPaise(toPaise(0.1) + toPaise(0.2));
  assert.equal(sum, 0.3);
  assert.equal(round2(199.504), 199.5);
  assert.equal(toPaise(199.5), 19950);
});

test('strict order state machine blocks invalid transitions', () => {
  assert.equal(canTransitionOrderStatus('placed', 'confirmed'), true);
  assert.equal(canTransitionOrderStatus('cancelled', 'shipped'), false);
  assert.equal(canTransitionOrderStatus('delivered', 'cancelled'), false);
  assert.equal(canTransitionOrderStatus('delivered', 'return_requested'), true);
  assert.equal(canTransitionOrderStatus('rto_initiated', 'returned'), true);
  assert.throws(() => assertOrderTransition('cancelled', 'shipped'), { status: 409 });
});

test('partial refund claws back minOrder coupon when kept balance drops below threshold', () => {
  const order = {
    id: 'ord-1',
    subtotal: 1000,
    couponDiscount: 200,
    couponMeta: { code: 'SAVE200', type: 'fixed', value: 200, minOrder: 1000 },
    accountDiscount: 0,
    prepaidDiscount: 0,
    gst: 0,
    gstIncluded: 0,
    amountPaid: 800,
    amountRefunded: 0,
    items: [
      { productId: 'p1', qty: 1, total: 500 },
      { productId: 'p2', qty: 1, total: 500 },
    ],
  };
  const res = calculatePartialRefund({ order, returnItems: [{ productId: 'p1', qty: 1 }] });
  assert.equal(res.grossReturn, 500);
  assert.equal(res.couponClawback, 200);
  assert.equal(res.refundableAmount, 300);
});

test('Razorpay HMAC signatures verify valid payloads and reject tampered ones', () => {
  process.env.RAZORPAY_KEY_ID = 'rzp_test_123';
  process.env.RAZORPAY_KEY_SECRET = 'secret_abc';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_xyz';

  const sig = crypto.createHmac('sha256', 'secret_abc').update('order_1|pay_1').digest('hex');
  assert.equal(verifyRazorpayCheckoutSignature({ razorpayOrderId: 'order_1', razorpayPaymentId: 'pay_1', signature: sig }), true);
  assert.equal(verifyRazorpayCheckoutSignature({ razorpayOrderId: 'order_1', razorpayPaymentId: 'pay_2', signature: sig }), false);

  const raw = Buffer.from('{"event":"payment.captured"}');
  const wSig = crypto.createHmac('sha256', 'whsec_xyz').update(raw).digest('hex');
  assert.equal(verifyRazorpayWebhookSignature(raw, wSig), true);
  assert.equal(verifyRazorpayWebhookSignature(Buffer.from('tampered'), wSig), false);
});

test('COD fraud shield disables COD after rapid burst attempts', async () => {
  const phone = `999${String(Date.now()).slice(-7)}`;
  const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
  assert.equal((await assessCodEligibility({ phone, ip })).allowed, true);
  await recordCodVelocity({ phone, ip });
  await recordCodVelocity({ phone, ip });
  await recordCodVelocity({ phone, ip });
  const blocked = await assessCodEligibility({ phone, ip });
  assert.equal(blocked.allowed, false);
});

test('Meta CAPI normalizes Indian phone numbers and hashes PII with SHA-256', () => {
  assert.equal(normalizePhoneForMeta('+91 98765-43210'), '919876543210');
  assert.equal(normalizePhoneForMeta('9876543210'), '919876543210');
  const ud = buildMetaUserData({ email: '  User@Example.COM ', phone: '9876543210', name: 'Aarav Sharma' });
  assert.equal(ud.em[0], crypto.createHash('sha256').update('user@example.com').digest('hex'));
  assert.equal(ud.ph[0], crypto.createHash('sha256').update('919876543210').digest('hex'));
});

test('Shiprocket pincode check validates 6-digit pincode cleanly', async () => {
  const bad = await checkPincodeServiceability({ pincode: '123' });
  assert.equal(bad.serviceable, false);
  const ok = await checkPincodeServiceability({ pincode: '342001', cod: true });
  assert.equal(ok.pincode, '342001');
  assert.equal(typeof ok.serviceable, 'boolean');
});
