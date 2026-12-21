import { PDFDocument, PDFFont, PDFPage, rgb } from 'pdf-lib';
import * as QRCode from 'qrcode';
import { drawCenteredLine, embedPdfFonts, hasArabicScript } from '../common/pdf-unicode.util';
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
  /** "Balcony · Row 3 · Seat 12" for an event with a seat map. */
  seat?: string | null;
}

/** Draws the QR code of `text` (error correction M) as black squares in a box of `size` points whose bottom-left corner is (x, y). */
export function drawQr(page: PDFPage, text: string, x: number, y: number, size: number): void {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const quiet = 2; // modules of white border around the code
  const cell = size / (n + quiet * 2);
  page.drawRectangle({ x, y, width: size, height: size, color: rgb(1, 1, 1) });
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      if (!qr.modules.get(row, col)) continue;
      page.drawRectangle({ x: x + (col + quiet) * cell, y: y + size - (row + quiet + 1) * cell, width: cell, height: cell, color: rgb(0, 0, 0) });
    }
  }
}

/** Cuts `text` with "..." so it fits `maxWidth` on one line. */
function fit(text: string, font: PDFFont, size: number, maxWidth: number): string {
  if (font.widthOfTextAtSize(text, size) <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && font.widthOfTextAtSize(`${t}...`, size) > maxWidth) t = t.slice(0, -1);
  return `${t}...`;
}

/** One A5 page per ticket: event, date, venue, holder, a QR code, the code in large type and the same code as a Code 128 barcode. Urdu / Arabic text is drawn with a real font. */
export async function buildTicketsPdf(tickets: TicketPdfEntry[]): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const fonts = await embedPdfFonts(pdf, tickets.some((t) => [t.storeName, t.eventName, t.holder, t.when, t.venue].some((v) => hasArabicScript(v ?? ''))));
  const font = fonts.latin;
  const bold = fonts.latinBold;
  const W = 420;
  const H = 595;
  const M = 36;
  const ink = rgb(0.1, 0.1, 0.1);
  const muted = rgb(0.4, 0.4, 0.4);

  for (const t of tickets) {
    const page = pdf.addPage([W, H]);
    const inner = W - M * 2;
    const center = (text: string, y: number, size: number, f: PDFFont, color = ink) =>
      drawCenteredLine(page, text, { centerX: W / 2, y, size, fonts, bold: f === bold, color, maxWidth: inner });

    page.drawRectangle({ x: 18, y: 18, width: W - 36, height: H - 36, borderColor: rgb(0.8, 0.8, 0.8), borderWidth: 1 });
    center(t.storeName, H - 64, 11, font, muted);
    center('ADMIT ONE', H - 96, 12, bold, muted);
    center(t.eventName, H - 138, 22, bold);
    let y = H - 172;
    if (t.when) { center(t.when, y, 13, font); y -= 22; }
    if (t.venue) { center(t.venue, y, 13, font); y -= 22; }
    if (t.seat) { center(t.seat, y, 15, bold); y -= 24; }
    if (t.holder) { center(`Holder: ${t.holder}`, y - 8, 11, font, muted); y -= 30; }
    center(`Ticket ${t.seq} of ${t.total}`, y - 8, 11, font, muted);

    // QR code (a phone camera or any scanner reads it; it carries only the ticket code)
    drawQr(page, t.code, (W - 110) / 2, 215, 110);

    // barcode: 1.7 pt per module keeps a 16-character code inside the page width
    const modules = code128TotalModules(t.code);
    const unit = Math.min(2, inner / (modules + 20));
    const barW = modules * unit;
    const x0 = (W - barW) / 2;
    const top = 190;
    for (const b of code128Bars(t.code)) page.drawRectangle({ x: x0 + b.x * unit, y: top - 60, width: b.w * unit, height: 60, color: rgb(0, 0, 0) });
    center(t.code, top - 84, 16, bold);
    center('Show this QR code or barcode at the door. Valid once.', 60, 9, font, muted);
  }

  return Buffer.from(await pdf.save());
}
