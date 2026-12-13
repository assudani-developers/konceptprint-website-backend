import { getSettings } from './db.js';

const esc = (v = '') => String(v ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

export function renderBrandedEmail({
  storeName,
  eyebrow = 'Koncept Print Studio',
  title = '',
  intro = '',
  otp = '',
  expiresMinutes = 10,
  detailsHtml = '',
  ctaLabel = '',
  ctaHref = '',
  securityNote = '',
  supportEmail = '',
  storeUrl = '',
} = {}) {
  let st = {};
  try { st = getSettings() || {}; } catch {}

  const brand = storeName || st.storeName || 'Koncept Print';
  const email = supportEmail || st.email || 'hello@konceptprint.in';
  const site = storeUrl || process.env.STORE_URL || 'https://konceptprint-website-frontend.vercel.app';
  const accent = /^#[0-9a-f]{3,6}$/i.test(st.brandColor || '') ? st.brandColor : '#6B1D2F';

  const safeOtp = esc(otp);
  const otpBlock = safeOtp
    ? `
      <div style="margin:24px 0;padding:24px 18px;background:#FAF8F8;border:1.5px dashed ${accent};border-radius:14px;text-align:center;">
        <div style="font-size:11px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:#75686D;margin-bottom:10px;">
          One-Time Verification Code
        </div>
        <div style="font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:34px;font-weight:700;letter-spacing:10px;color:${accent};line-height:1.2;padding-left:10px;">
          ${safeOtp}
        </div>
        <div style="margin-top:10px;font-size:12.5px;color:#4A3F43;">
          Valid for <strong>${Number(expiresMinutes) || 10} minutes</strong>
        </div>
      </div>
    `
    : '';

  const ctaBlock = ctaLabel && ctaHref
    ? `
      <div style="margin:24px 0 8px;text-align:center;">
        <a href="${esc(ctaHref)}" style="display:inline-block;padding:13px 28px;background:${accent};color:#FFFFFF;text-decoration:none;border-radius:10px;font-weight:600;font-size:14.5px;">
          ${esc(ctaLabel)}
        </a>
      </div>
    `
    : '';

  const noteBlock = securityNote
    ? `
      <div style="margin-top:20px;padding:12px 14px;border-radius:10px;background:#FDF4E5;border:1px solid #F2DFB8;font-size:12.5px;line-height:1.5;color:#7C4A0E;">
        ${esc(securityNote)}
      </div>
    `
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${esc(title || brand)}</title>
</head>
<body style="margin:0;padding:0;background:#F3EEF0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Plus Jakarta Sans',Arial,sans-serif;color:#171214;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F3EEF0;padding:28px 14px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#FFFFFF;border-radius:16px;overflow:hidden;border:1px solid #EAE1E4;box-shadow:0 12px 32px -18px rgba(23,18,20,0.22);">
          <tr>
            <td style="background:${accent};padding:22px 28px;color:#FFFFFF;">
              <div style="font-size:11px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:#D7B785;margin-bottom:4px;">
                ${esc(eyebrow)}
              </div>
              <div style="font-family:Georgia,'Times New Roman',serif;font-size:24px;font-weight:400;letter-spacing:-0.01em;color:#FFFFFF;">
                ${esc(brand)}
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              ${title ? `<h1 style="margin:0 0 10px;font-family:Georgia,'Times New Roman',serif;font-size:26px;font-weight:400;line-height:1.2;color:#171214;">${esc(title)}</h1>` : ''}
              ${intro ? `<p style="margin:0;font-size:15px;line-height:1.6;color:#4A3F43;">${esc(intro)}</p>` : ''}
              ${otpBlock}
              ${detailsHtml}
              ${ctaBlock}
              ${noteBlock}
            </td>
          </tr>
          <tr>
            <td style="padding:18px 28px;background:#FAF8F8;border-top:1px solid #EAE1E4;font-size:12px;line-height:1.6;color:#75686D;">
              Need help? Reply to <a href="mailto:${esc(email)}" style="color:${accent};text-decoration:underline;">${esc(email)}</a> or visit
              <a href="${esc(site)}" style="color:${accent};text-decoration:underline;">${esc(site.replace(/^https?:\/\//, ''))}</a>.<br />
              © ${new Date().getFullYear()} ${esc(brand)}. Custom Print &amp; Corporate Gifting Studio.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function renderOtpEmail({ purpose = 'login', otp, expiresMinutes = 10, storeName } = {}) {
  const map = {
    checkout: {
      eyebrow: 'Order Email Verification',
      title: 'Verify your email to place your order',
      intro: 'Enter this 6-digit verification code on checkout to confirm your email and secure your order receipt & tracking.',
    },
    register: {
      eyebrow: 'Welcome to Koncept Print',
      title: 'Confirm your email address',
      intro: 'Enter this 6-digit verification code to finish creating your Koncept Print account.',
    },
    forgot: {
      eyebrow: 'Password Reset',
      title: 'Reset your account password',
      intro: 'Use the 6-digit verification code below to set a new password for your Koncept Print account.',
    },
    login: {
      eyebrow: 'Instant Login Code',
      title: 'Your sign-in verification code',
      intro: 'Use this 6-digit one-time code to log in to your Koncept Print account securely without typing a password.',
    },
  };
  const copy = map[purpose] || map.login;
  return renderBrandedEmail({
    storeName,
    eyebrow: copy.eyebrow,
    title: copy.title,
    intro: copy.intro,
    otp,
    expiresMinutes,
    securityNote: 'Security notice: Never share this verification code with anyone. If you did not request this email, you can safely ignore it.',
  });
}
