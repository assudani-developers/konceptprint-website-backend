import test from 'node:test';
import assert from 'node:assert/strict';
import { renderBrandedEmail, renderOtpEmail } from '../lib/emailTemplates.js';

test('renderOtpEmail outputs responsive maroon-and-cream OTP HTML across purposes', () => {
  for (const purpose of ['login', 'register', 'checkout', 'forgot']) {
    const html = renderOtpEmail({ purpose, otp: '482910', expiresMinutes: 10, storeName: 'Koncept Print' });
    assert.match(html, /482910/);
    assert.match(html, /Valid for <strong>10 minutes<\/strong>/);
    assert.match(html, /Koncept Print/);
    assert.match(html, /One-Time Verification Code/);
  }
});

test('renderBrandedEmail escapes HTML characters inside dynamic inputs', () => {
  const html = renderBrandedEmail({
    title: '<script>alert(1)</script>',
    otp: '123456',
  });
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});
