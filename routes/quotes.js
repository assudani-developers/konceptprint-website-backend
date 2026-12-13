import { Router } from 'express';
import { col, insert, code } from '../lib/db.js';
import { optionalUser, requireUser } from '../lib/auth.js';
import { rateLimit } from '../lib/rateLimit.js';
import { sendMail } from '../lib/mailer.js';
import { renderNotificationEmail } from '../lib/emailTemplates.js';
import { getSettings } from '../lib/db.js';

const r = Router();
const s = (v, n = 500) => (typeof v === 'string' ? v.trim().slice(0, n) : '');

export const QUOTE_STATUSES = ['new', 'in-review', 'quoted', 'accepted', 'closed'];

r.post('/', optionalUser, rateLimit({ windowMs: 60 * 60e3, max: 15 }), (req, res) => {
  const settings = getSettings();
  if (settings.bulkQuotesEnabled === false || settings.businessEnabled === false) {
    return res.status(403).json({ error: 'Bulk quote requests are currently paused by the store admin.' });
  }
  const b = req.body || {};
  const q = {
    company: s(b.company), contactName: s(b.contactName), email: s(b.email).toLowerCase(), phone: s(b.phone),
    gstin: s(b.gstin).toUpperCase(), city: s(b.city), deadline: s(b.deadline), budget: s(b.budget),
    message: s(b.message, 3000), fileUrl: s(b.fileUrl), fileName: s(b.fileName),
    items: (Array.isArray(b.items) ? b.items : []).slice(0, 20).map((i) => ({
      product: s(i.product, 120), qty: Math.max(1, Math.floor(Number(i.qty) || 0)), notes: s(i.notes, 500),
    })).filter((i) => i.product),
  };
  if (!q.company || !q.contactName || !q.email || !q.phone) return res.status(400).json({ error: 'Company, contact name, email and phone are required.' });
  if (!q.items.length) return res.status(400).json({ error: 'Please add at least one product with quantity.' });
  const quote = insert('quotes', { number: code('KQ'), userId: req.user?.id || null, ...q, status: 'new', quotedAmount: null, adminNote: '' });
  insert('leads', {
    name: q.contactName, company: q.company, email: q.email, phone: q.phone, source: 'Bulk quote', stage: 'new',
    value: Number(String(q.budget).replace(/[^\d]/g, '')) || 0, quoteId: quote.id, userId: req.user?.id || null, tags: ['bulk'],
    message: q.items.map((i) => `${i.product} × ${i.qty}`).join(', '),
  });
  sendMail({
    to: getSettings().email,
    subject: `New bulk quote ${quote.number} — ${q.company}`,
    text: q.items.map((i) => `${i.product} × ${i.qty}`).join('\n'),
    html: renderNotificationEmail({
      eyebrow: 'New Bulk RFQ Alert',
      title: `Quote ${quote.number} from ${q.company}`,
      intro: `${q.contactName} submitted a bulk printing quotation request.`,
      rows: [
        { label: 'Company', value: q.company },
        { label: 'Contact', value: `${q.contactName} · ${q.phone}` },
        { label: 'Email', value: q.email },
        { label: 'Requested Items', value: q.items.map((i) => `${i.product} × ${i.qty}`).join(', ') },
      ],
    }),
  });
  res.json({ quote });
});

r.get('/mine', requireUser, (req, res) => {
  res.json(col('quotes').filter((q) => q.userId === req.user.id || q.email === req.user.email));
});

export default r;
