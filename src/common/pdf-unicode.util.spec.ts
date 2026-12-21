import { PDFDocument } from 'pdf-lib';
import { buildTicketsPdf } from '../tickets/ticket-pdf.util';
import { drawCenteredLine, embedPdfFonts, fitLine, hasArabicScript, isRtlLine, lineWidth, splitRuns } from './pdf-unicode.util';

describe('pdf-unicode: script detection and runs', () => {
  it('detects Arabic-script text (Urdu, Arabic, Persian) and nothing else', () => {
    expect(hasArabicScript('فاطمہ احمد')).toBe(true);
    expect(hasArabicScript('Ali Khan 2027')).toBe(false);
    expect(hasArabicScript('')).toBe(false);
  });

  it('a line is right-to-left when its first letter is Arabic-script', () => {
    expect(isRtlLine('سالانہ جلسہ Lahore')).toBe(true);
    expect(isRtlLine('Lahore سالانہ')).toBe(false);
    expect(isRtlLine('2027 سالانہ')).toBe(true); // digits and spaces do not decide the direction
  });

  it('keeps spaces inside an Arabic phrase with it, and numbers as their own run', () => {
    const runs = splitRuns('عالمی مشاعرہ ۲۰۲۷');
    expect(runs.map((r) => r.kind)).toEqual(['ar', 'neu', 'num']);
    expect(runs[0].text).toBe('عالمی مشاعرہ');
  });

  it('splits Latin, Arabic and Latin digits into separate runs', () => {
    expect(splitRuns('Holder: فاطمہ 12').map((r) => r.kind)).toEqual(['lat', 'neu', 'ar', 'neu', 'num']);
  });
});

describe('pdf-unicode: drawing', () => {
  it('embeds the Arabic font only when asked, and draws a mixed line without throwing', async () => {
    const pdf = await PDFDocument.create();
    const plain = await embedPdfFonts(pdf, false);
    expect(plain.arabic).toBeNull();
    const fonts = await embedPdfFonts(pdf, true);
    expect(fonts.arabic).not.toBeNull();
    const page = pdf.addPage([400, 200]);
    drawCenteredLine(page, 'Holder: فاطمہ احمد 2027 ✓', { centerX: 200, y: 100, size: 14, fonts });
    expect((await pdf.save()).length).toBeGreaterThan(1000);
  });

  it('cuts a too-long line with "..." so it fits, and never returns a wider line', async () => {
    const pdf = await PDFDocument.create();
    const fonts = await embedPdfFonts(pdf, true);
    for (const text of ['A very long event name '.repeat(8), 'عالمی مشاعرہ '.repeat(10)]) {
      const cut = fitLine(text, fonts, true, 20, 200);
      expect(cut.endsWith('...')).toBe(true);
      expect(lineWidth(cut, fonts, true, 20)).toBeLessThanOrEqual(200);
    }
    expect(fitLine('Short', fonts, false, 12, 200)).toBe('Short');
  });

  it('without the Arabic font, Arabic characters become "?" instead of failing', async () => {
    const pdf = await PDFDocument.create();
    const fonts = await embedPdfFonts(pdf, false);
    const page = pdf.addPage([300, 100]);
    expect(() => drawCenteredLine(page, 'سلام', { centerX: 150, y: 50, size: 12, fonts })).not.toThrow();
  });
});

describe('ticket PDF', () => {
  const entry = (over: Partial<Parameters<typeof buildTicketsPdf>[0][0]> = {}) => ({
    code: 'TK-AB2C-9XYZ-K7MN', seq: 1, total: 1, storeName: 'Zahra Events', eventName: 'Spring Gala', holder: 'Ali', when: '15 Mar 2027', venue: 'City Hall', ...over,
  });

  it('makes one valid page per ticket, with Latin-only tickets staying small (no Arabic font embedded)', async () => {
    const latin = await buildTicketsPdf([entry(), entry({ seq: 2, code: 'TK-ZZ2C-9XYZ-K7MN' })]);
    expect((await PDFDocument.load(latin)).getPageCount()).toBe(2);
    const urdu = await buildTicketsPdf([entry({ eventName: 'عالمی مشاعرہ ۲۰۲۷', holder: 'فاطمہ احمد' })]);
    expect((await PDFDocument.load(urdu)).getPageCount()).toBe(1);
    const latinOne = await buildTicketsPdf([entry()]);
    expect(urdu.length).toBeGreaterThan(latinOne.length); // only the Urdu ticket carries the font subset
  });
});
