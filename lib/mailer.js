import nodemailer from 'nodemailer';
import { enqueueJob, registerJobHandler, runWithResilience } from './infra/redisClient.js';

export const mailConfigured = () => Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);

let transport = null;
const getTransport = () => {
  if (!transport) {
    const port = Number(process.env.SMTP_PORT) || 465;
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transport;
};

export async function sendMail({ to, subject, text }) {
  if (!to) return { sent: false };
  if (!mailConfigured()) {
    console.log(`\n[mail:not-configured] to=${to}\nsubject=${subject}\n${text}\n`);
    return { sent: false };
  }
  try {
    await runWithResilience('smtp_mail', () =>
      getTransport().sendMail({
        from: process.env.SMTP_FROM || `Koncept Print <${process.env.SMTP_USER}>`,
        to,
        subject,
        text,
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
