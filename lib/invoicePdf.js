import PDFDocument from 'pdfkit';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const rs = (n, decimals = 2) => {
  const num = Number(n) || 0;
  return `Rs. ${num.toLocaleString('en-IN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
};
const fmtDate = (iso) => {
  const d = iso ? new Date(iso) : new Date();
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

const PAY_LABEL = { cod: 'Cash on delivery', phonepe: 'UPI / Card (PhonePe)', wallet: 'Koncept wallet', credit: 'Net-30 Credit', bank: 'Bank transfer' };
const PAY_STATUS = { paid: 'Paid', partial: 'Partially paid', pending: 'Pending', failed: 'Failed', refunded: 'Refunded' };

/**
 * Render a GST Tax Invoice PDF binary Buffer for an order.
 */
export function renderInvoicePdfBuffer(o, s = {}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: `Invoice ${o.invoiceNo || o.number}`, Author: s.storeName || 'Koncept Print' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const W = doc.page.width - 80;
    const left = 40;
    const right = left + W;
    const brandColor = '#6B1D2F';
    const ink = '#171214';
    const muted = '#5A5054';
    const line = '#E5DCE0';

    // Top accent rule
    doc.rect(left, 36, W, 4).fill(brandColor);

    // Header: Store details vs Invoice Meta
    doc.fillColor(ink).font('Helvetica-Bold').fontSize(20).text(s.storeName || 'Koncept Print', left, 54);
    let yLeft = 78;
    doc.font('Helvetica').fontSize(9).fillColor(muted);
    if (s.address) { doc.text(s.address, left, yLeft, { width: 250 }); yLeft = doc.y + 2; }
    const contactLine = [s.phone, s.email].filter(Boolean).join(' · ');
    if (contactLine) { doc.text(contactLine, left, yLeft, { width: 250 }); yLeft = doc.y + 2; }
    if (s.gstin) { doc.text(`GSTIN: ${s.gstin}`, left, yLeft, { width: 250 }); yLeft = doc.y + 2; }

    const invNo = o.invoiceNo || `INV-${String(o.number || '').replace(/^KP-?/, '')}`;
    doc.fillColor(ink).font('Helvetica-Bold').fontSize(18).text('TAX INVOICE', left + 260, 54, { width: W - 260, align: 'right' });
    doc.font('Helvetica').fontSize(9.5).fillColor(muted)
      .text(`Invoice no.: ${invNo}`, left + 260, 78, { width: W - 260, align: 'right' })
      .text(`Order no.: ${o.number || o.id}`, { width: W - 260, align: 'right' })
      .text(`Date: ${fmtDate(o.createdAt)}`, { width: W - 260, align: 'right' });
    const yRight = doc.y;

    let y = Math.max(yLeft, yRight) + 16;
    doc.moveTo(left, y).lineTo(right, y).strokeColor(line).lineWidth(1).stroke();
    y += 14;

    // Billed To & Payment boxes
    const addr = o.address || {}; // where the goods go: decides the place of supply
    const bill = o.billingAddress || addr;
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor(brandColor).text('BILLED TO', left, y);
    doc.font('Helvetica-Bold').fontSize(10).fillColor(ink).text(o.company || bill.name || 'Customer', left, y + 13, { width: 250 });
    doc.font('Helvetica').fontSize(9).fillColor(muted);
    if (o.company && bill.name) doc.text(bill.name, { width: 250 });
    const addrLine1 = [bill.line1, bill.line2].filter(Boolean).join(', ');
    if (addrLine1) doc.text(addrLine1, { width: 250 });
    const addrCity = `${[bill.city, bill.state].filter(Boolean).join(', ')} ${bill.pincode || ''}`.trim();
    if (addrCity) doc.text(addrCity, { width: 250 });
    const custContact = [bill.phone, bill.email].filter(Boolean).join(' · ');
    if (custContact) doc.text(custContact, { width: 250 });
    if (o.gstin) doc.font('Helvetica-Bold').fillColor(ink).text(`GSTIN: ${o.gstin}`, { width: 250 });
    if (o.billingAddress) doc.font('Helvetica').fillColor(muted).text(`Ship to: ${[addr.name, addr.line1, addr.line2, addr.city, addr.state, addr.pincode].filter(Boolean).join(', ')}`, { width: 250 });
    const billBottom = doc.y;

    doc.font('Helvetica-Bold').fontSize(8.5).fillColor(brandColor).text('PAYMENT & SUPPLY', left + 290, y);
    doc.font('Helvetica').fontSize(9.5).fillColor(ink)
      .text(`${PAY_LABEL[o.paymentMethod] || o.paymentMethod || 'Prepaid'} · ${PAY_STATUS[o.paymentStatus] || o.paymentStatus || 'Pending'}`, left + 290, y + 13, { width: W - 290 });
    if ((o.amountPaid || 0) > 0 && o.amountPaid < (o.total || 0)) {
      doc.fillColor(muted).fontSize(9).text(`Paid: ${rs(o.amountPaid)} · Due: ${rs(o.amountDue)}`, { width: W - 290 });
    }
    doc.fillColor(muted).fontSize(9).text(`Place of supply: ${addr.state || s.storeState || 'Rajasthan'}`, { width: W - 290 });
    const payBottom = doc.y;

    y = Math.max(billBottom, payBottom) + 18;

    // GST Calculations (same rules as website/app/invoice/[id]/page.js)
    const disc = (o.accountDiscount || o.businessDiscount || 0) + (o.couponDiscount || 0) + (o.prepaidDiscount || 0);
    const home = (s.storeState || '').toLowerCase();
    const intra = addr.state && (home ? home === addr.state.toLowerCase() : (s.address || '').toLowerCase().includes(addr.state.toLowerCase()));
    const ratio = o.subtotal ? (o.subtotal - disc) / o.subtotal : 1;
    const items = (o.items || []).map((i) => {
      const taxableV = i.taxable ?? r2((i.total || 0) * ratio);
      const rate = i.gstRate ?? s.gstRate ?? 18;
      return { ...i, taxableV, rate, tax: i.gst ?? r2((taxableV * rate) / 100) };
    });
    const charges = (o.shipping || 0) + (o.codFee || 0);
    const chargeTax = r2((o.gst || 0) - items.reduce((a, l) => a + l.tax, 0));
    const taxable = r2(items.reduce((a, l) => a + l.taxableV, 0) + charges);
    const exact = r2(taxable + (o.gst || 0));
    const byRate = {};
    for (const l of items) byRate[l.rate] = r2((byRate[l.rate] || 0) + l.tax);
    if (chargeTax > 0) byRate[s.gstRate || 18] = r2((byRate[s.gstRate || 18] || 0) + chargeTax);

    // Table header
    const cols = [
      { label: '#', x: left, w: 22, align: 'left' },
      { label: 'Item', x: left + 24, w: 185, align: 'left' },
      { label: 'HSN', x: left + 212, w: 42, align: 'left' },
      { label: 'Qty', x: left + 256, w: 50, align: 'right' },
      { label: 'Rate', x: left + 308, w: 58, align: 'right' },
      { label: 'Taxable', x: left + 368, w: 62, align: 'right' },
      { label: 'GST', x: left + 432, w: 83, align: 'right' },
    ];
    doc.rect(left, y, W, 22).fill('#F6F3EE');
    doc.fillColor(ink).font('Helvetica-Bold').fontSize(8.5);
    for (const c of cols) doc.text(c.label, c.x + 4, y + 7, { width: c.w - 6, align: c.align });
    y += 26;

    // Item rows
    items.forEach((it, idx) => {
      if (y > 700) { doc.addPage(); y = 44; }
      const selTxt = [...Object.entries(it.selections || {}).map(([k, v]) => `${k}: ${v}`), ...Object.values(it.custom || {}).map((c) => `${c.label}: ${c.value}`)].join(' · ');
      const title = `${it.name || 'Item'}${it.mode === 'blank' ? ' (blank)' : ''}`;
      doc.font('Helvetica-Bold').fontSize(9).fillColor(ink).text(title, cols[1].x + 4, y, { width: cols[1].w - 6 });
      let rowEnd = doc.y;
      if (selTxt) {
        doc.font('Helvetica').fontSize(7.8).fillColor(muted).text(selTxt, cols[1].x + 4, rowEnd + 1, { width: cols[1].w - 6 });
        rowEnd = doc.y;
      }
      doc.font('Helvetica').fontSize(8.8).fillColor(ink)
        .text(String(idx + 1), cols[0].x + 4, y, { width: cols[0].w - 6 })
        .text(String(it.hsn || '4911'), cols[2].x + 4, y, { width: cols[2].w - 6 })
        .text(`${it.qty} ${it.unitLabel || 'pcs'}`, cols[3].x + 4, y, { width: cols[3].w - 6, align: 'right' })
        .text(rs(it.unit), cols[4].x + 4, y, { width: cols[4].w - 6, align: 'right' })
        .text(rs(it.taxableV), cols[5].x + 4, y, { width: cols[5].w - 6, align: 'right' })
        .text(`${it.rate}% (${rs(it.tax)})`, cols[6].x + 4, y, { width: cols[6].w - 6, align: 'right' });

      y = Math.max(rowEnd, y + 14) + 7;
      doc.moveTo(left, y).lineTo(right, y).strokeColor('#EFEAE4').lineWidth(0.75).stroke();
      y += 7;
    });

    if (y > 620) { doc.addPage(); y = 44; }
    y += 10;

    // Summary box right-aligned
    const sumX = left + W - 230;
    const sumW = 230;
    const sumLine = (label, val, bold = false) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 9.2).fillColor(bold ? ink : muted)
        .text(label, sumX, y, { width: 125 })
        .fillColor(ink)
        .text(val, sumX + 125, y, { width: sumW - 125, align: 'right' });
      y += bold ? 18 : 15;
    };

    sumLine('Subtotal', rs(o.subtotal));
    if (disc > 0) sumLine('Discounts', `-${rs(disc)}`);
    sumLine('Shipping', rs(o.shipping || 0));
    if ((o.codFee || 0) > 0) sumLine('COD fee', rs(o.codFee));
    sumLine('Taxable value', rs(taxable));
    for (const [rate, t] of Object.entries(byRate).filter(([, v]) => v > 0)) {
      if (intra) {
        sumLine(`CGST @ ${Number(rate) / 2}%`, rs(t / 2));
        sumLine(`SGST @ ${Number(rate) / 2}%`, rs(t / 2));
      } else {
        sumLine(`IGST @ ${rate}%`, rs(t));
      }
    }
    if (Math.abs((o.total || 0) - exact) >= 0.01) {
      const diff = (o.total || 0) - exact;
      sumLine('Round off', `${diff > 0 ? '+' : '-'}${rs(Math.abs(diff))}`);
    }
    doc.moveTo(sumX, y).lineTo(right, y).strokeColor(ink).lineWidth(1).stroke();
    y += 8;
    sumLine('Total', rs(o.total, 0), true);

    doc.font('Helvetica').fontSize(8.2).fillColor(muted).text(
      `This is a computer-generated GST tax invoice and does not require a physical signature. Thank you for choosing ${s.storeName || 'Koncept Print'}.`,
      left,
      Math.min(770, Math.max(y + 24, 710)),
      { width: W }
    );

    doc.end();
  });
}
