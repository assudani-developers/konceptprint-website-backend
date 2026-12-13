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

function getTransport(cfg) {
  const sig = `${cfg.host}:${cfg.port}:${cfg.user}:${cfg.pass}`;
  if (!cachedTransport || cachedSig !== sig) {
    cachedSig = sig;
    cachedTransport = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.port === 465,
      pool: true,
      maxConnections: 3,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
      auth: { user: cfg.user, pass: cfg.pass },
    });
  }
  return cachedTransport;
}

export async function sendMail({ to, subject, text, html }) {
  if (!to) return { sent: false };
  const cfg = getSmtpConfig();
  if (!cfg.configured) {
    console.log(`\n[mail:not-configured] to=${to}\nsubject=${subject}\n${text || ''}\n`);
    return { sent: false };
  }
  try {
    await runWithResilience('smtp_mail', () =>
      getTransport(cfg).sendMail({
        from: cfg.from || `Koncept Print <${cfg.user}>`,
        to,
        subject,
        text,
        ...(html ? { html } : {}),
      })
    );
    return { sent: true };
  } catch (e) {
    console.error('Mail failed:', e.message);
    return { sent: false, error: e.message };
  }
}

registerJobHandler('mail', sendMail);

export function queueMail(payload) {
  return enqueueJob('mail', payload);
}
