import nodemailer from 'nodemailer';
import { getSettings } from './db.js';
import { enqueueJob, registerJobHandler, runWithResilience } from './infra/redisClient.js';

export function getSmtpConfig() {
  const s = getSettings() || {};
  const host = String(s.smtpHost || process.env.SMTP_HOST || '').trim();
  const port = Number(s.smtpPort || process.env.SMTP_PORT || 587);
  const user = String(s.smtpUser || process.env.SMTP_USER || '').trim();
  let pass = String(s.smtpPass || process.env.SMTP_PASS || '').trim();
  // Gmail App Passwords are 16 chars often pasted with spaces ("abcd efgh ijkl mnop")
  if (/gmail/i.test(host) || /^[a-z]{4}\s+[a-z]{4}\s+[a-z]{4}\s+[a-z]{4}$/i.test(pass)) {
    pass = pass.replace(/\s+/g, '');
  }
  const from = String(s.smtpFrom || process.env.SMTP_FROM || (user ? `Koncept Print <${user}>` : '')).trim();
  return {
    configured: Boolean(host && user && pass),
    host,
    port: Number.isFinite(port) && port > 0 ? port : 587,
    user,
    pass,
    from,
  };
}

export const mailConfigured = () => getSmtpConfig().configured;

let cachedSig = '';
let cachedTransport = null;

function createSmtpTransport(cfg, portOverride = null) {
  const port = portOverride || cfg.port;
  return nodemailer.createTransport({
    host: cfg.host,
    port,
    secure: port === 465,
    requireTLS: port === 587,
    pool: false,
    family: 4,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    tls: { minVersion: 'TLSv1.2' },
    auth: { user: cfg.user, pass: cfg.pass },
  });
}

function getTransport(cfg) {
  const sig = `${cfg.host}:${cfg.port}:${cfg.user}:${cfg.pass}`;
  if (!cachedTransport || cachedSig !== sig) {
    cachedSig = sig;
    cachedTransport = createSmtpTransport(cfg);
  }
  return cachedTransport;
}

export async function sendMail({ to, subject, text, html, replyTo } = {}) {
  if (!to) return { sent: false, error: 'Recipient email is missing.' };
  const cfg = getSmtpConfig();
  if (!cfg.configured) {
    console.log(`\n[mail:not-configured] to=${to}\nsubject=${subject}\n${text || ''}\n`);
    return { sent: false, error: 'Email server is not configured.' };
  }
  const msg = {
    from: cfg.from || `Koncept Print <${cfg.user}>`,
    replyTo: replyTo || cfg.user,
    to,
    subject,
    text,
    ...(html ? { html } : {}),
  };
  try {
    let info;
    try {
      info = await runWithResilience(
        'smtp_mail',
        () => getTransport(cfg).sendMail(msg),
        { maxAttempts: 2, baseDelayMs: 600, timeoutMs: 12000 }
      );
    } catch (primaryErr) {
      if (cfg.port === 465 && /gmail|smtp/i.test(cfg.host)) {
        info = await createSmtpTransport(cfg, 587).sendMail(msg);
      } else {
        throw primaryErr;
      }
    }
    const accepted = Array.isArray(info?.accepted) && info.accepted.length > 0;
    const rejected = Array.isArray(info?.rejected) && info.rejected.length > 0;
    if (!accepted || rejected) {
      const reason = `Mail server rejected delivery (${(info?.rejected || []).join(', ') || 'not accepted'}).`;
      console.error('[mail:rejected]', { to, subject, accepted: info?.accepted, rejected: info?.rejected, response: info?.response });
      return { sent: false, error: reason };
    }
    console.log(`[mail:sent] to=${to} id=${info.messageId || ''} resp=${info.response || ''}`);
    return { sent: true, messageId: info.messageId || '', response: info.response || '' };
  } catch (e) {
    console.error('[mail:failed]', to, e.message);
    return { sent: false, error: e.message };
  }
}

registerJobHandler('mail', sendMail);

export function queueMail(payload) {
  return enqueueJob('mail', payload);
}
