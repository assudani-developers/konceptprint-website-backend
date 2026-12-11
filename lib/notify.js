// Customer emails when an order moves forward. Toggle with Settings → notifyCustomers.
import { getSettings } from './db.js';
import { sendMail } from './mailer.js';

const MESSAGES = {
  confirmed: 'is confirmed. Our team is preparing your design.',
  designing: 'is with our designers. A proof is on its way.',
  proof: 'has a design proof ready. Please review and approve it so we can start printing.',
  printing: 'is being printed.',
  shipped: 'has been shipped.',
  delivered: 'has been delivered. We hope you love it!',
  cancelled: 'has been cancelled. If you paid online, your refund will be processed to the original payment method.',
  returned: 'has been marked as returned.',
};

export function notifyCustomer(order, event) {
  const st = getSettings();
  if (st.notifyCustomers === false || !MESSAGES[event] || !order?.address?.email) return;
  const link = `${process.env.STORE_URL || ''}/order/${order.id}`;
  const tracking = event === 'shipped' && order.trackingId ? `\nCourier: ${order.courier || ''}  Tracking: ${order.trackingId}${order.trackingUrl ? `\n${order.trackingUrl}` : ''}` : '';
  const proof = event === 'proof' && order.proofUrl ? `\nView proof: ${order.proofUrl.startsWith('http') ? order.proofUrl : (process.env.PUBLIC_API_URL || '') + order.proofUrl}` : '';
  sendMail({
    to: order.address.email,
    subject: `Order ${order.number} update — ${st.storeName || 'Koncept Print'}`,
    text: `Hi ${order.address.name},\n\nYour order ${order.number} ${MESSAGES[event]}${tracking}${proof}\n\nTrack your order: ${link}\n\nNeed help? WhatsApp ${st.whatsapp || st.phone || ''}\n— ${st.storeName || 'Koncept Print'}`,
  });
}
