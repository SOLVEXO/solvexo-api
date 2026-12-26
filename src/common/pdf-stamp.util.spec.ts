import { PDFDocument } from 'pdf-lib';
import { stampIdentity, stampPdfBuffer, wantsPdfStamp } from './pdf-stamp.util';

describe('pdf stamp', () => {
  it('stamps when either the file or the whole product asks, PDFs only', () => {
    expect(wantsPdfStamp({ pdfStampingEnabled: false }, { stampPdf: true }, 'application/pdf')).toBe(true);
    expect(wantsPdfStamp({ pdfStampingEnabled: true }, { stampPdf: false }, 'application/pdf')).toBe(true);
    expect(wantsPdfStamp({ pdfStampingEnabled: false }, { stampPdf: false }, 'application/pdf')).toBe(false);
    expect(wantsPdfStamp({ pdfStampingEnabled: true }, { stampPdf: true }, 'application/zip')).toBe(false);
  });

  it('prefers the real guest address over the synthetic login', () => {
    expect(stampIdentity({ email: 'guest-1@x.invalid', contactEmail: 'a@b.com' }, 'id')).toBe('a@b.com');
    expect(stampIdentity(null, 'id')).toBe('id');
  });

  it('returns a changed, readable PDF even with a non-Latin name', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.addPage();
    const original = Buffer.from(await doc.save());
    const out = await stampPdfBuffer(original, 'احمد@example.com', 'ORD-1');
    expect(out.length > original.length).toBe(true);
    expect((await PDFDocument.load(out)).getPageCount()).toBe(2);
  });

  it('refuses a broken file instead of handing it out unstamped', async () => {
    await expect(stampPdfBuffer(Buffer.from('not a pdf'), 'a@b.com', '1')).rejects.toThrow();
  });
});
