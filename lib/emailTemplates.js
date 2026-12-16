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
  minimalFooter = false,
} = {}) {
  let st = {};
  try { st = getSettings() || {}; } catch {}

  const brand = storeName || st.storeName || 'Koncept Print';
  const email = supportEmail || st.smtpUser || process.env.SMTP_USER || st.email || 'hello@konceptprint.in';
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
              ${minimalFooter
                ? `Need help? Reply to <a href="mailto:${esc(email)}" style="color:${accent};text-decoration:underline;">${esc(email)}</a>.`
                : `Need help? Reply to <a href="mailto:${esc(email)}" style="color:${accent};text-decoration:underline;">${esc(email)}</a> or visit <a href="${esc(site)}" style="color:${accent};text-decoration:underline;">${esc(site.replace(/^https?:\/\//, ''))}</a>.`}<br />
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
    minimalFooter: true,
    securityNote: 'Security notice: Never share this verification code with anyone. If you did not request this email, you can safely ignore it.',
  });
}

export function renderNotificationEmail({ eyebrow = 'Koncept Print Studio', title, intro, rows = [], ctaLabel, ctaHref, note } = {}) {
  const cleanRows = (rows || []).filter((r) => r && r.label && r.value !== undefined && r.value !== '');
  const detailsHtml = cleanRows.length
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:20px 0 6px;border:1px solid #EAE1E4;border-radius:12px;overflow:hidden;background:#FAF8F8;">
        ${cleanRows.map((r, i) => `
          <tr>
            <td style="padding:10px 14px;font-size:13px;color:#75686D;font-weight:600;width:36%;${i > 0 ? 'border-top:1px solid #EAE1E4;' : ''}">${esc(r.label)}</td>
            <td style="padding:10px 14px;font-size:13.5px;color:#171214;font-weight:500;${i > 0 ? 'border-top:1px solid #EAE1E4;' : ''}">${esc(r.value)}</td>
          </tr>
        `).join('')}
      </table>`
    : '';
  return renderBrandedEmail({ eyebrow, title, intro, detailsHtml, ctaLabel, ctaHref, securityNote: note });
}

export function renderOrderUpdateEmail({ order = {}, event = 'confirmed', message = '', proofUrl = '', trackUrl = '' } = {}) {
  const statusLabel = String(event || 'update').replace(/[-_]/g, ' ').toUpperCase();
  const rows = [
    { label: 'Order Number', value: order.number || order.id },
    { label: 'Status', value: statusLabel },
    ...(order.total ? [{ label: 'Order Total', value: `₹${Number(order.total).toLocaleString('en-IN')}` }] : []),
    ...(order.courier ? [{ label: 'Courier', value: order.courier }] : []),
    ...(order.trackingId ? [{ label: 'Tracking ID', value: order.trackingId }] : []),
  ];
  return renderNotificationEmail({
    eyebrow: `Order Update · ${statusLabel}`,
    title: `Order ${order.number || ''} ${statusLabel.toLowerCase()}`,
    intro: `Hi ${order.address?.name || 'there'}, your order ${order.number || ''} ${message}`,
    rows,
    ctaLabel: proofUrl ? 'Review Design Proof' : (trackUrl ? 'Track Your Order' : ''),
    ctaHref: proofUrl || order.trackingUrl || trackUrl || '',
  });
}

const PROMO_THEMES = {
  royal: { headerBg: '#6B1D2F', badgeBg: '#F8ECEF', badgeText: '#6B1D2F', eyebrowColor: '#D7B785', ctaBg: '#6B1D2F' },
  festive: { headerBg: '#0E4B3A', badgeBg: '#E6F4ED', badgeText: '#0E4B3A', eyebrowColor: '#F6D594', ctaBg: '#0E4B3A' },
  corporate: { headerBg: '#18294A', badgeBg: '#EEF2FA', badgeText: '#18294A', eyebrowColor: '#D7B785', ctaBg: '#18294A' },
  clearance: { headerBg: '#861826', badgeBg: '#FEF3F2', badgeText: '#861826', eyebrowColor: '#FDE047', ctaBg: '#861826' },
};

export function renderPromotionalEmail({
  theme = 'royal',
  badge = 'LIMITED TIME OFFER',
  headline = 'Custom Print & Merch Studio Deals',
  subtitle = '',
  body = '',
  offerCode = '',
  offerNote = 'Apply code at cart before checkout',
  imageUrl = '',
  ctaLabel = 'Shop Offer Now',
  ctaHref = '',
  recipientName = '',
  storeName,
} = {}) {
  let st = {};
  try { st = getSettings() || {}; } catch {}
  const brand = storeName || st.storeName || 'Koncept Print';
  const email = st.email || process.env.SMTP_USER || '';
  const site = (process.env.STORE_URL || 'https://konceptprint-website-frontend.vercel.app').replace(/\/$/, '');
  const apiBase = (process.env.PUBLIC_API_URL || 'https://konceptwebsite.piyushassudani.in').replace(/\/$/, '');
  const t = PROMO_THEMES[theme] || PROMO_THEMES.royal;

  const resolvedImg = imageUrl
    ? (/^https?:\/\//i.test(imageUrl) ? imageUrl : `${imageUrl.startsWith('/stock/') ? site : apiBase}${imageUrl}`)
    : '';
  const resolvedCta = ctaHref
    ? (/^https?:\/\//i.test(ctaHref) ? ctaHref : `${site}${ctaHref.startsWith('/') ? '' : '/'}${ctaHref}`)
    : `${site}/products`;

  const paras = String(body || '')
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);

  const greeting = recipientName ? `Hi ${esc(String(recipientName).split(' ')[0])},` : 'Hello from Koncept Studio,';
  const bodyHtml = paras.length
    ? paras.map((line) => {
        if (/^[-*•]\s+/.test(line)) {
          return `<div style="margin:6px 0;padding-left:14px;font-size:14.5px;line-height:1.55;color:#4A3F43;"><span style="color:${t.ctaBg};font-weight:700;margin-right:6px;">&#10003;</span>${esc(line.replace(/^[-*•]\s+/, ''))}</div>`;
        }
        return `<p style="margin:0 0 12px;font-size:15px;line-height:1.62;color:#4A3F43;">${esc(line)}</p>`;
      }).join('')
    : '';

  const imgBlock = resolvedImg
    ? `<div style="margin:0 0 22px;border-radius:12px;overflow:hidden;border:1px solid #EAE1E4;">
         <img src="${esc(resolvedImg)}" alt="${esc(headline)}" style="display:block;width:100%;max-height:290px;object-fit:cover;" />
       </div>`
    : '';

  const codeClean = String(offerCode || '').trim().toUpperCase();
  const promoBlock = codeClean
    ? `<div style="margin:22px 0;padding:18px;border-radius:12px;border:1.5px dashed ${t.ctaBg};background:${t.badgeBg};text-align:center;">
         <div style="font-size:10.5px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:${t.badgeText};margin-bottom:6px;">Use Promo Code</div>
         <div style="font-family:'SFMono-Regular',Consolas,Menlo,monospace;font-size:24px;font-weight:800;letter-spacing:4px;color:#171214;">${esc(codeClean)}</div>
         ${offerNote ? `<div style="margin-top:6px;font-size:12px;color:#4A3F43;">${esc(offerNote)}</div>` : ''}
       </div>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${esc(headline || brand)}</title>
</head>
<body style="margin:0;padding:0;background:#F3EEF0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#171214;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F3EEF0;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;background:#FFFFFF;border-radius:18px;overflow:hidden;border:1px solid #EAE1E4;box-shadow:0 16px 36px -20px rgba(23,18,20,0.24);">
          <tr>
            <td style="background:${t.headerBg};padding:22px 28px;color:#FFFFFF;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td>
                    <div style="font-family:Georgia,'Times New Roman',serif;font-size:24px;color:#FFFFFF;">${esc(brand)}</div>
                    <div style="font-size:11.5px;color:rgba(255,255,255,0.78);margin-top:2px;">Custom Printing · Corporate Kits · Personalised Merch</div>
                  </td>
                  ${badge ? `<td align="right" valign="middle"><span style="display:inline-block;padding:5px 10px;border-radius:999px;background:rgba(255,255,255,0.16);color:${t.eyebrowColor};font-size:10.5px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;">${esc(badge)}</span></td>` : ''}
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              ${imgBlock}
              <p style="margin:0 0 8px;font-size:13.5px;font-weight:600;color:${t.ctaBg};">${greeting}</p>
              <h1 style="margin:0 0 10px;font-family:Georgia,'Times New Roman',serif;font-size:28px;font-weight:400;line-height:1.18;color:#171214;">${esc(headline)}</h1>
              ${subtitle ? `<p style="margin:0 0 16px;font-size:16px;line-height:1.5;color:#171214;font-weight:500;">${esc(subtitle)}</p>` : ''}
              ${bodyHtml}
              ${promoBlock}
              ${ctaLabel ? `<div style="margin:24px 0 8px;text-align:center;">
                <a href="${esc(resolvedCta)}" style="display:inline-block;padding:14px 30px;background:${t.ctaBg};color:#FFFFFF;text-decoration:none;border-radius:10px;font-weight:700;font-size:15px;">${esc(ctaLabel)} &rarr;</a>
              </div>` : ''}
            </td>
          </tr>
          <tr>
            <td style="padding:14px 28px;background:#FAF8F8;border-top:1px solid #EAE1E4;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font-size:11.5px;color:#4A3F43;text-align:center;">
                <tr>
                  <td style="padding:4px;">&#10003; Free Digital Proof</td>
                  <td style="padding:4px;">&#10003; 18% GST Tax Invoice</td>
                  <td style="padding:4px;">&#10003; Pan-India Delivery</td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px;background:#F6F1F3;border-top:1px solid #EAE1E4;font-size:12px;line-height:1.55;color:#75686D;text-align:center;">
              Questions or bulk inquiries? Reply to <a href="mailto:${esc(email)}" style="color:${t.ctaBg};text-decoration:underline;">${esc(email)}</a>
              &nbsp;·&nbsp; <a href="${esc(site)}" style="color:${t.ctaBg};text-decoration:underline;">Visit Store</a><br />
              © ${new Date().getFullYear()} ${esc(brand)}. Sent with permission to registered shoppers &amp; partners.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}
