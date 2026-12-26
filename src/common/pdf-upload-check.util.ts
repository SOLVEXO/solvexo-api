import { PDFDocument } from 'pdf-lib';

/** Larger files are not opened just to check them (memory). */
export const PDF_CHECK_MAX_BYTES = 50 * 1024 * 1024;

/**
 * A warning for the seller when a PDF cannot be edited (password / permissions lock, or damaged): buyer-name stamping
 * would fail on every download, and the preview may not render. The upload itself is still accepted.
 */
export async function pdfProblem(file: { originalname: string; mimetype: string; size: number; buffer: Buffer }): Promise<string | null> {
  const isPdf = file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname);
  if (!isPdf || file.size > PDF_CHECK_MAX_BYTES) return null;
  try {
    await PDFDocument.load(file.buffer, { updateMetadata: false });
    return null;
  } catch (e: any) {
    return /encrypt/i.test(String(e?.message))
      ? 'This PDF is password protected. Buyer-name stamping and the preview will not work: upload an unlocked copy.'
      : 'This PDF could not be read. Buyer-name stamping and the preview may not work: check the file or export it again.';
  }
}
