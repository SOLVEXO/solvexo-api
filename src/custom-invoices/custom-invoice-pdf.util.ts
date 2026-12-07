/* eslint-disable prettier/prettier */
import { PDFDocument, PDFFont, PDFPage, PDFString, StandardFonts, rgb } from 'pdf-lib';
import { repairMojibake } from '@/common/repair-mojibake.util';
import type { InvoiceStore } from '../draft-orders/draft-order-invoice.util';
import { formatMoney } from './custom-invoice-totals.util';
import type { ClientSnapshot, InvoiceCurrency, InvoiceLine, InvoiceStatus } from './custom-invoice.schemas';

/** Everything the PDF prints. Built by the service from the invoice, the settings and Solvexo's legal details. */
export interface CustomInvoicePdfData {
  number: string; // "Draft" for a draft preview
  status: InvoiceStatus;
  currency: InvoiceCurrency;
  issueDate: Date | null;
  dueDate: Date | null;
  /** For a draft, which has no due date yet: printed as "14 days after issue". */
  daysUntilDue?: number | null;
  paidAt: Date | null;
  client: ClientSnapshot;
  lines: InvoiceLine[];
  subtotal: number; discountAmount: number; discountLabel: string; taxAmount: number; taxLabel: string; total: number;
  memo: string; footer: string; customFields: { name: string; value: string }[];
  payUrl: string | null;
  bank: { accountTitle: string; bankName: string; iban: string; accountNumber: string } | null;
}
export interface CustomInvoiceIssuer {
  name: string; legalName: string; address: string; ntn: string; strn: string; email: string; phone: string; website: string;
  accent: string; logo: InvoiceStore['logo'];
}

/** The extra characters the standard PDF fonts can print (WinAnsi): dashes, curly quotes, bullet, ellipsis, euro, trade mark. */
const WIN_ANSI_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
/** One line of text the PDF font can print: tabs and line breaks become spaces, anything it cannot print becomes "?". */
const safe = (s: unknown) => [...repairMojibake(String(s ?? '')).replace(/[\t\r\n]+/g, ' ')]
  .map((ch) => (/[\x20-\x7E\xA0-\xFF]/.test(ch) || WIN_ANSI_EXTRA.includes(ch) ? ch : '?')).join('');
const PAGE_W = 595.28, PAGE_H = 841.89, M = 44;
const fmtDate = (d: Date | null) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Karachi' }) : '');

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of repairMojibake(String(text ?? '')).split(/\r?\n/).map(safe)) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
      if (line) out.push(line);
      // a single word longer than the column (a long link) is cut, not left to overflow
      let w = word;
      while (font.widthOfTextAtSize(w, size) > width && w.length > 1) {
        let cut = w.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut), size) > width) cut--;
        out.push(w.slice(0, cut)); w = w.slice(cut);
      }
      line = w;
    }
    out.push(line);
  }
  return out.length ? out : [''];
}

function inkOn(hex: string) {
  const n = parseInt(hex, 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2] < 0.5 ? rgb(1, 1, 1) : rgb(0.07, 0.07, 0.07);
}

const BADGE: Record<InvoiceStatus, string> = { draft: 'DRAFT', open: 'DUE', paid: 'PAID', void: 'VOID', uncollectible: 'UNCOLLECTIBLE' };

/** A Stripe-style A4 invoice: brand header, issuer and client, amount due, items (several pages when long), totals, how to pay. */
export async function buildCustomInvoicePdf(d: CustomInvoicePdfData, issuer: CustomInvoiceIssuer): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Invoice ${d.number}`);
  doc.setAuthor(issuer.legalName || issuer.name);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const hex = /^#?([0-9a-f]{6})$/i.exec(issuer.accent ?? '')?.[1] ?? 'D97757';
  const accent = rgb(parseInt(hex.slice(0, 2), 16) / 255, parseInt(hex.slice(2, 4), 16) / 255, parseInt(hex.slice(4, 6), 16) / 255);
  const ink = rgb(0.1, 0.1, 0.12), muted = rgb(0.42, 0.42, 0.46), rule = rgb(0.87, 0.87, 0.89), green = rgb(0.09, 0.5, 0.24), light = rgb(0.97, 0.97, 0.975);
  const money = (n: number) => formatMoney(n, d.currency);
  const right = PAGE_W - M;

  let page: PDFPage = doc.addPage([PAGE_W, PAGE_H]);
  let y = PAGE_H - M;
  const text = (t: string, x: number, size: number, f: PDFFont = font, color = ink, alignRight = false) => {
    const s = safe(t);
    page.drawText(s, { x: alignRight ? x - f.widthOfTextAtSize(s, size) : x, y, size, font: f, color });
  };
  const colDesc = M, colQty = 330, colUnit = 435, colAmt = right;
  const tableHead = () => {
    text('Description', colDesc, 8.5, bold, muted); text('Qty', colQty, 8.5, bold, muted, true); text('Unit price', colUnit, 8.5, bold, muted, true); text('Amount', colAmt, 8.5, bold, muted, true);
    y -= 7; page.drawLine({ start: { x: M, y }, end: { x: right, y }, thickness: 0.8, color: ink }); y -= 15;
  };
  const room = (h: number, withHead = false) => {
    if (y - h >= M + 36) return;
    page = doc.addPage([PAGE_W, PAGE_H]); y = PAGE_H - M;
    if (withHead) tableHead();
  };

  // ── header: logo / name (left), INVOICE + status (right) ──
  const top = y;
  let logoDrawn = false;
  if (issuer.logo) {
    try {
      const img = issuer.logo.kind === 'png' ? await doc.embedPng(issuer.logo.bytes) : await doc.embedJpg(issuer.logo.bytes);
      const k = Math.min(150 / img.width, 40 / img.height, 1);
      page.drawImage(img, { x: M, y: top - img.height * k, width: img.width * k, height: img.height * k });
      logoDrawn = true;
    } catch { logoDrawn = false; }
  }
  // The logo already carries the name: the name is printed only when there is no logo (or it could not be read).
  if (!logoDrawn) { y = top - 24; text(issuer.name, M, 18, bold, accent); }
  y = top - 18; text('Invoice', right, 22, bold, ink, true);
  const badge = BADGE[d.status];
  const bw = bold.widthOfTextAtSize(badge, 8.5) + 14;
  const badgeColor = d.status === 'paid' ? green : d.status === 'open' ? accent : muted;
  y -= 22;
  page.drawRectangle({ x: right - bw, y: y - 4, width: bw, height: 16, color: badgeColor });
  page.drawText(badge, { x: right - bw + 7, y, size: 8.5, font: bold, color: d.status === 'open' ? inkOn(hex) : rgb(1, 1, 1) });
  y = top - 70;

  // ── invoice facts ──
  const facts: [string, string][] = [['Invoice number', d.number], ['Date of issue', fmtDate(d.issueDate) || 'Not issued yet'], ['Date due', fmtDate(d.dueDate) || (d.daysUntilDue != null ? (d.daysUntilDue === 0 ? 'On issue' : `${d.daysUntilDue} day${d.daysUntilDue === 1 ? '' : 's'} after issue`) : '—')]];
  if (d.paidAt) facts.push(['Date paid', fmtDate(d.paidAt)]);
  for (const [k, v] of facts) { text(k, M, 9.5, font, muted); text(v, M + 100, 9.5, bold); y -= 14; }
  for (const f of d.customFields) { text(f.name, M, 9.5, font, muted); text(f.value, M + 100, 9.5, bold); y -= 14; }
  y -= 12;

  // ── from / bill to ──
  const colW = (right - M) / 2 - 10;
  const fromLines = [issuer.legalName || issuer.name, ...wrap(issuer.address, font, 9.5, colW), issuer.ntn ? `NTN ${issuer.ntn}` : '', issuer.strn ? `STRN ${issuer.strn}` : '', issuer.email, issuer.phone, issuer.website].filter(Boolean);
  const c = d.client;
  const toLines = [c.company || c.name, c.company ? c.name : '', ...c.address.flatMap((l) => wrap(l, font, 9.5, colW)), c.email, c.phone, c.taxId ? `Tax ID ${c.taxId}` : ''].filter(Boolean);
  const blockTop = y;
  text('From', M, 8.5, bold, muted); y -= 14;
  fromLines.forEach((l, i) => { text(l, M, 9.5, i === 0 ? bold : font, i === 0 ? ink : muted); y -= 13; });
  const afterFrom = y;
  y = blockTop; const toX = M + colW + 20;
  text('Bill to', toX, 8.5, bold, muted); y -= 14;
  toLines.forEach((l, i) => { text(l, toX, 9.5, i === 0 ? bold : font, i === 0 ? ink : muted); y -= 13; });
  y = Math.min(y, afterFrom) - 16;

  // ── amount due ──
  const headline = d.status === 'paid' ? `${money(d.total)} paid${d.paidAt ? ` on ${fmtDate(d.paidAt)}` : ''}`
    : d.status === 'void' ? `${money(d.total)} — this invoice was cancelled`
    : `${money(d.total)} due${d.dueDate ? ` ${fmtDate(d.dueDate)}` : ''}`;
  text(headline, M, 15, bold, d.status === 'paid' ? green : ink); y -= 16;
  if (d.payUrl && ['open', 'uncollectible'].includes(d.status)) {
    const label = 'Pay online';
    text(label, M, 10, bold, accent);
    try {
      const w = bold.widthOfTextAtSize(label, 10);
      const annot = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [M, y - 3, M + w, y + 11], Border: [0, 0, 0], A: { Type: 'Action', S: 'URI', URI: PDFString.of(d.payUrl) } }));
      page.node.addAnnot(annot);
    } catch { /* the link printed at the end still works */ }
    y -= 14;
  }
  if (d.memo.trim()) { y -= 6; for (const l of wrap(d.memo, font, 9.5, right - M)) { text(l, M, 9.5, font, muted); y -= 13; } }
  y -= 14;

  // ── items ──
  tableHead();
  for (const l of d.lines) {
    const desc = wrap(l.description, bold, 9.5, colQty - 50 - colDesc);
    const more = [...(l.details ? wrap(l.details, font, 8.5, colQty - 50 - colDesc) : []), ...(l.discountPercent ? [`${l.discountPercent}% off`] : [])];
    room(desc.length * 13 + more.length * 11 + 12, true);
    const rowTop = y;
    for (const s of desc) { text(s, colDesc, 9.5, bold); y -= 13; }
    for (const s of more) { text(s, colDesc, 8.5, font, muted); y -= 11; }
    const after = y;
    y = rowTop;
    text(`${l.quantity}${l.unitLabel ? ` ${l.unitLabel}` : ''}`, colQty, 9.5, font, ink, true);
    text(money(l.unitAmount), colUnit, 9.5, font, ink, true);
    text(money(l.amount), colAmt, 9.5, font, ink, true);
    y = after - 3;
    page.drawLine({ start: { x: M, y }, end: { x: right, y }, thickness: 0.5, color: rule });
    y -= 15;
  }

  // ── totals ──
  const totals: [string, string, boolean][] = [['Subtotal', money(d.subtotal), false]];
  if (d.discountAmount > 0) totals.push([d.discountLabel || 'Discount', `-${money(d.discountAmount)}`, false]);
  if (d.taxAmount > 0) totals.push([d.taxLabel || 'Tax', money(d.taxAmount), false]);
  totals.push(['Total', money(d.total), true]);
  if (d.status === 'paid') totals.push(['Amount paid', `-${money(d.total)}`, false]);
  totals.push(['Amount due', money(d.status === 'paid' || d.status === 'void' ? 0 : d.total), true]);
  room(totals.length * 17 + 10);
  for (const [k, v, strong] of totals) {
    text(k, colUnit, strong ? 10.5 : 9.5, strong ? bold : font, strong ? ink : muted, true);
    text(v, colAmt, strong ? 10.5 : 9.5, strong ? bold : font, ink, true);
    y -= 17;
  }

  // ── how to pay ──
  if (['open', 'uncollectible'].includes(d.status) && (d.bank || d.payUrl)) {
    y -= 10;
    const bankLines = d.bank ? [
      `Account title: ${d.bank.accountTitle}`, d.bank.bankName ? `Bank: ${d.bank.bankName}` : '', d.bank.iban ? `IBAN: ${d.bank.iban}` : '',
      d.bank.accountNumber ? `Account number: ${d.bank.accountNumber}` : '', `Reference: ${d.number} (type it in the transfer note)`,
    ].filter(Boolean) : [];
    const linkLines = d.payUrl ? wrap(d.payUrl, font, 8.5, right - M - 24) : [];
    const h = 22 + (bankLines.length ? 14 + bankLines.length * 13 : 0) + (linkLines.length ? 16 + linkLines.length * 11 : 0);
    room(h + 10);
    page.drawRectangle({ x: M, y: y - h + 12, width: right - M, height: h, color: light, borderColor: rule, borderWidth: 0.6 });
    y -= 4;
    text('How to pay', M + 12, 9.5, bold); y -= 16;
    if (linkLines.length) {
      text(d.bank ? 'Online (card, or upload your bank transfer receipt):' : 'Pay online by card:', M + 12, 9, font, muted); y -= 12;
      for (const l of linkLines) { text(l, M + 12, 8.5, font, accent); y -= 11; }
      y -= 5;
    }
    if (bankLines.length) {
      text('Bank transfer:', M + 12, 9, font, muted); y -= 13;
      for (const l of bankLines) { text(l, M + 12, 9.5); y -= 13; }
    }
    y -= 8;
  }

  if (d.footer.trim()) {
    y -= 10;
    for (const l of wrap(d.footer, font, 8.5, right - M)) { room(12); text(l, M, 8.5, font, muted); y -= 11; }
  }

  // ── page footers ──
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    const s = safe(`${d.number} - ${money(d.total)} ${d.status === 'paid' ? 'paid' : 'due'}${d.dueDate && d.status !== 'paid' ? ` ${fmtDate(d.dueDate)}` : ''}`);
    p.drawText(s, { x: M, y: M - 18, size: 8, font, color: muted });
    const pg = `Page ${i + 1} of ${pages.length}`;
    p.drawText(pg, { x: right - font.widthOfTextAtSize(pg, 8), y: M - 18, size: 8, font, color: muted });
  });

  return Buffer.from(await doc.save());
}
