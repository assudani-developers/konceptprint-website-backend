// Customer emails when an order moves forward. Toggle with Settings → notifyCustomers.
import { getSettings } from './db.js';
import { sendMail } from './mailer.js';
import { renderOrderUpdateEmail } from './emailTemplates.js';

const MESSAGES = {
  confirmed: 'is confirmed. Our studio team is reviewing your artwork & specifications.',
  designing: 'is currently with our print designers. Your digital proof is on the way.',
  proof: 'has a digital design proof ready. Review and approve it so production starts cleanly.',
  printing: 'is now in production on our in-house presses.',
  shipped: 'has been dispatched and is on its way to you.',
  delivered: 'has been delivered. Thank you for printing with Koncept Print!',
  cancelled: 'has been cancelled. Any online payment will be refunded to your original source.',
  returned: 'has been marked as returned.',
};

export function notifyCustomer(order, event) {
  const st = getSettings();
  if (st.notifyCustomers === false || !MESSAGES[event] || !order?.address?.email) return;
  const storeUrl = (process.env.STORE_URL || 'https://konceptprint-website-frontend.vercel.app').replace(/\/$/, '');
  const apiBase = (process.env.PUBLIC_API_URL || 'https://konceptwebsite.piyushassudani.in').replace(/\/$/, '');
  const link = `${storeUrl}/order/${order.id}${order.viewToken ? `?k=${encodeURIComponent(order.viewToken)}` : ''}`;
  const tracking = event === 'shipped' && order.trackingId ? `\nCourier: ${order.courier || ''}  Tracking: ${order.trackingId}${order.trackingUrl ? `\n${order.trackingUrl}` : ''}` : '';
  const proofUrl = event === 'proof' && order.proofUrl ? (order.proofUrl.startsWith('http') ? order.proofUrl : `${apiBase}${order.proofUrl}`) : '';
  const proofText = proofUrl ? `\nView proof: ${proofUrl}` : '';

  sendMail({
    to: order.address.email,
    subject: `Order ${order.number} update — ${st.storeName || 'Koncept Print'}`,
    text: `Hi ${order.address.name},\n\nYour order ${order.number} ${MESSAGES[event]}${tracking}${proofText}\n\nTrack your order: ${link}\n\nNeed help? WhatsApp ${st.whatsapp || st.phone || ''}\n— ${st.storeName || 'Koncept Print'}`,
    html: renderOrderUpdateEmail({
      order,
      event,
      message: MESSAGES[event],
      proofUrl,
      trackUrl: link,
    }),
  });
}
