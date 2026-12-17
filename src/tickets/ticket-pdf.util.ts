import { PDFDocument, PDFFont, StandardFonts, rgb } from 'pdf-lib';
import { code128Bars, code128TotalModules } from './code128.util';

export interface TicketPdfEntry {
  code: string;
  /** 1-based seat number inside the order item, and how many tickets that item has. */
  seq: number;
  total: number;
  storeName: string;
  eventName: string;
  holder: string | null;
  /** Already formatted in the store's time zone (empty = no date was set). */
  when: string;
  venue: string | null;
}

/** The standard Helvetica font can only draw WinAnsi characters (Urdu, emoji, ... would throw), so anything it can't encode becomes "?". */
function safe(text: string, font: PDFFont): string {
  let out = '';
  for (const ch of String(text ?? '').replace(/\s+/g, ' ')) {
    try { font.encodeText(ch); out += ch; } catch { out += '?'; }
  }
  return out;
}

/** Cuts `text` with "..." so it fits `maxWidth` on one line. */
function fit(text: string, font: PDFFont, size: number, maxWidth: number): string {
  if (font.widthOfTextAtSize(text, size) <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && font.widthOfTextAtSize(`${t}...`, size) > maxWidth) t = t.slice(0, -1);
  return `${t}...`;
}

/** One A5 page per ticket: event, date, venue, holder, the code in large type and the same code as a Code 128 barcode. */
export async function buildTicketsPdf(tickets: TicketPdfEntry[]): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 420;
  const H = 595;
  const M = 36;
  const ink = rgb(0.1, 0.1, 0.1);
  const muted = rgb(0.4, 0.4, 0.4);

  for (const t of tickets) {
    const page = pdf.addPage([W, H]);
    const inner = W - M * 2;
    const center = (text: string, y: number, size: number, f: PDFFont, color = ink) => {
      const s = fit(safe(text, f), f, size, inner);
      page.drawText(s, { x: (W - f.widthOfTextAtSize(s, size)) / 2, y, size, font: f, color });
    };

    page.drawRectangle({ x: 18, y: 18, width: W - 36, height: H - 36, borderColor: rgb(0.8, 0.8, 0.8), borderWidth: 1 });
    center(t.storeName, H - 64, 11, font, muted);
    center('ADMIT ONE', H - 96, 12, bold, muted);
    center(t.eventName, H - 138, 22, bold);
    let y = H - 172;
    if (t.when) { center(t.when, y, 13, font); y -= 22; }
    if (t.venue) { center(t.venue, y, 13, font); y -= 22; }
    if (t.holder) { center(`Holder: ${t.holder}`, y - 8, 11, font, muted); y -= 30; }
    center(`Ticket ${t.seq} of ${t.total}`, y - 8, 11, font, muted);

    // barcode: 1.7 pt per module keeps a 16-character code inside the page width
    const modules = code128TotalModules(t.code);
    const unit = Math.min(2, inner / (modules + 20));
    const barW = modules * unit;
    const x0 = (W - barW) / 2;
    const top = 250;
    for (const b of code128Bars(t.code)) page.drawRectangle({ x: x0 + b.x * unit, y: top - 90, width: b.w * unit, height: 90, color: rgb(0, 0, 0) });
    center(t.code, top - 118, 18, bold);
    center('Show this code or barcode at the door. Valid once.', 70, 9, font, muted);
  }

  return Buffer.from(await pdf.save());
}
