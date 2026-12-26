import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';

/** Stamp when the seller ticked it on this file, or switched it on for the whole product. PDFs only. */
export function wantsPdfStamp(digital: any, file: any, mimeType: string): boolean {
  return mimeType === 'application/pdf' && !!(file?.stampPdf || digital?.pdfStampingEnabled);
}

/** Licences bought on an order for one product (only when the seller sells by the licence), across its matching lines. */
export function licenceCount(digital: any, order: any, productId: string, orderItemId?: string | null): number {
  if (!digital?.multiLicense) return 1;
  const items: any[] = (order?.sellerOrders ?? []).flatMap((s: any) => s.items ?? []);
  const own = items.filter((i) => (orderItemId ? String(i._id) === orderItemId : String(i.productId) === productId));
  return Math.max(1, own.reduce((n, i) => n + (Number(i.quantity) || 0), 0));
}

/** Who the copy is licensed to. Guests have a synthetic login address, so their real one is `contactEmail`. */
export function stampIdentity(user: any, fallback: string): string {
  return user?.contactEmail || user?.email || fallback;
}

/** Writes the buyer's name on every page. Throws on a PDF that cannot be edited (encrypted / broken): never hand out an unstamped copy. */
export async function stampPdfBuffer(buffer: Buffer, licensedTo: string, orderNumber: string, licences = 1): Promise<Buffer> {
  const pdf = await PDFDocument.load(buffer);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  // Helvetica cannot draw characters outside Latin-1.
  const who = licensedTo.replace(/[^\x20-\x7e\xa0-\xff]/g, '?');
  const line = [`Licensed to: ${who}`, licences > 1 ? `${licences} licences` : '', orderNumber ? `Order: ${orderNumber}` : ''].filter(Boolean).join(' | ');

  for (const page of pdf.getPages()) {
    const { width, height } = page.getSize();
    page.drawText(line, { x: 20, y: 15, size: 8, font, color: rgb(0.5, 0.5, 0.5), opacity: 0.6 });
    page.drawText(who, {
      x: width / 2 - 100,
      y: height / 2,
      size: 30,
      font,
      color: rgb(0.85, 0.85, 0.85),
      opacity: 0.15,
      rotate: { type: 'degrees' as any, angle: 45 },
    });
  }
  return Buffer.from(await pdf.save());
}
