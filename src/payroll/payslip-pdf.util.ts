/* eslint-disable prettier/prettier */
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';

/** The standard PDF fonts only draw Latin-1: swap common symbols and drop anything else (an Urdu name keeps its Latin part). */
export const pdfSafe = (s: unknown) =>
  String(s ?? '')
    .replace(/[×]/g, 'x').replace(/[–—]/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/…/g, '...').replace(/−/g, '-')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '')
    .trim();
const money = (n: number) => `Rs ${Math.round(n ?? 0).toLocaleString('en-PK')}`;
const monthName = (m: string) => new Date(`${m}-15T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** A one-page payslip: who, earnings, deductions, net pay and how it was paid. */
export async function buildPayslipPdf(l: any, opts: { generatedOn: string; company?: string }): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.14, 0.14, 0.16), muted = rgb(0.42, 0.42, 0.46), line = rgb(0.86, 0.85, 0.82), accent = rgb(0.85, 0.47, 0.34);
  const L = 48, R = 547;
  let y = 790;
  const text = (p: PDFPage, s: unknown, x: number, yy: number, f: PDFFont, size = 10, color = ink) => p.drawText(pdfSafe(s), { x, y: yy, size, font: f, color });
  const right = (s: unknown, xRight: number, yy: number, f: PDFFont, size = 10, color = ink) => {
    const t = pdfSafe(s);
    page.drawText(t, { x: xRight - f.widthOfTextAtSize(t, size), y: yy, size, font: f, color });
  };
  const rule = () => { page.drawLine({ start: { x: L, y }, end: { x: R, y }, thickness: 0.7, color: line }); };

  text(page, opts.company ?? 'Solvexo', L, y, bold, 18, accent);
  right('PAYSLIP', R, y + 2, bold, 14);
  y -= 18;
  right(monthName(l.month), R, y, font, 10, muted);
  y -= 24; rule(); y -= 20;

  const s = l.snapshot ?? {};
  const who: [string, unknown][] = [
    ['Name', s.name], ['Designation', s.designation], ['Department', s.department], ['Employee code', s.employeeCode],
    ['CNIC', s.cnic], ['NTN', s.ntn], ['Joined', s.joinDate], ['Days paid', s.totalDays ? `${s.payableDays} of ${s.totalDays}` : null],
  ].filter(([, v]) => v != null && v !== '') as [string, unknown][];
  who.forEach(([k, v], i) => {
    const col = i % 2, row = Math.floor(i / 2);
    const x = col ? 310 : L, yy = y - row * 16;
    text(page, k, x, yy, font, 9, muted);
    text(page, v, x + 80, yy, font, 10);
  });
  y -= Math.ceil(who.length / 2) * 16 + 12; rule(); y -= 22;

  const table = (title: string, rows: { label: string; detail?: string; amountPKR: number }[], total: number, totalLabel: string) => {
    text(page, title, L, y, bold, 11); y -= 16;
    for (const r of rows) {
      text(page, r.label, L, y, font, 10);
      right(money(r.amountPKR), R, y, font, 10);
      if (r.detail) { y -= 12; text(page, r.detail.slice(0, 95), L + 8, y, font, 8, muted); }
      y -= 16;
    }
    if (!rows.length) { text(page, 'None', L, y, font, 10, muted); y -= 16; }
    rule(); y -= 14;
    text(page, totalLabel, L, y, bold, 10); right(money(total), R, y, bold, 10); y -= 24;
  };
  const earnings = [
    ...(l.earnings ?? []).map((e: any) => ({ label: e.label, detail: e.detail, amountPKR: e.amountPKR })),
    ...(l.adjustments ?? []).filter((x: any) => x.kind === 'bonus' || x.kind === 'reimbursement').map((x: any) => ({ label: x.label, detail: x.note ?? undefined, amountPKR: x.amountPKR })),
  ];
  table('Earnings', earnings, l.grossPKR, 'Gross pay');
  table('Deductions', (l.deductions ?? []).map((d: any) => ({ label: d.label, detail: d.detail, amountPKR: d.amountPKR })), l.totalDeductionsPKR, 'Total deductions');

  page.drawRectangle({ x: L, y: y - 10, width: R - L, height: 30, color: rgb(0.97, 0.95, 0.92) });
  text(page, 'Net pay', L + 10, y, bold, 12); right(money(l.netPKR), R - 10, y, bold, 13);
  y -= 40;

  const paid = l.status === 'paid'
    ? `Paid on ${l.paidOn ?? ''} by ${({ bank: 'bank transfer', jazzcash: 'JazzCash', easypaisa: 'Easypaisa', cash: 'cash' } as Record<string, string>)[l.paidMethod] ?? l.paidMethod ?? ''}${l.paidReference ? ` (ref ${l.paidReference})` : ''}`
    : 'Not paid yet';
  text(page, paid, L, y, font, 10, muted); y -= 14;
  if (s.accountNumber) { text(page, `To ${s.accountTitle ?? ''} ${s.bankName ?? ''} ${String(s.accountNumber).replace(/.(?=.{4})/g, '*')}`, L, y, font, 9, muted); y -= 14; }
  if (l.eobiEmployerPKR) { text(page, `Employer EOBI contribution: ${money(l.eobiEmployerPKR)} (paid by Solvexo, not deducted)`, L, y, font, 9, muted); y -= 14; }

  text(page, `Generated ${opts.generatedOn}. This is a computer-generated payslip and needs no signature.`, L, 40, font, 8, muted);
  return Buffer.from(await doc.save());
}
