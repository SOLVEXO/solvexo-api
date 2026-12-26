import { PDFDocument } from 'pdf-lib';
import { pdfProblem } from './pdf-upload-check.util';

const file = (originalname: string, buffer: Buffer, mimetype = 'application/pdf') => ({ originalname, mimetype, buffer, size: buffer.length });

describe('pdf upload check', () => {
  it('says nothing for a normal PDF or another file type', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    expect(await pdfProblem(file('a.pdf', Buffer.from(await doc.save())))).toBe(null);
    expect(await pdfProblem(file('a.zip', Buffer.from('zip'), 'application/zip'))).toBe(null);
  });

  it('warns about a PDF that cannot be read', async () => {
    expect(await pdfProblem(file('a.pdf', Buffer.from('broken')))).toContain('could not be read');
  });
});
