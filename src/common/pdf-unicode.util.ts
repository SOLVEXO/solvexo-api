import { readFileSync } from 'fs';
import { join } from 'path';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, PDFFont, StandardFonts } from 'pdf-lib';

/**
 * PDFs built with the standard Helvetica font can only draw Western characters. Names written in Urdu / Arabic / Persian
 * need a real font. Noto Naskh Arabic (SIL Open Font License, see assets/fonts/OFL.txt) covers all three; fontkit shapes the letters
 * (joining forms) and returns them in visual order, so a right-to-left name prints correctly.
 */
const ARABIC_SCRIPT = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/;

export const hasArabicScript = (text: string): boolean => ARABIC_SCRIPT.test(String(text ?? ''));

const fontFile = (name: string) => readFileSync(join(__dirname, '..', 'assets', 'fonts', name));
let cache: { regular: Buffer; bold: Buffer } | null = null;
function fontBytes() {
  if (!cache) cache = { regular: fontFile('NotoNaskhArabic-Regular.ttf'), bold: fontFile('NotoNaskhArabic-Bold.ttf') };
  return cache;
}

export interface PdfFonts {
  latin: PDFFont;
  latinBold: PDFFont;
  /** null when the Arabic-script font could not be loaded (the PDF then falls back to "?" for those characters, never fails). */
  arabic: PDFFont | null;
  arabicBold: PDFFont | null;
}

/** Embeds Helvetica plus (only when `needArabic`) the Arabic-script font, so a Latin-only PDF stays small. */
export async function embedPdfFonts(pdf: PDFDocument, needArabic: boolean): Promise<PdfFonts> {
  const latin = await pdf.embedFont(StandardFonts.Helvetica);
  const latinBold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let arabic: PDFFont | null = null;
  let arabicBold: PDFFont | null = null;
  if (needArabic) {
    try {
      pdf.registerFontkit(fontkit);
      const b = fontBytes();
      arabic = await pdf.embedFont(b.regular, { subset: true });
      arabicBold = await pdf.embedFont(b.bold, { subset: true });
    } catch { arabic = null; arabicBold = null; }
  }
  return { latin, latinBold, arabic, arabicBold };
}

/** The font that can draw `text`: the Arabic-script font for Arabic/Urdu/Persian text, Helvetica otherwise. */
export function fontFor(text: string, fonts: PdfFonts, bold = false): PDFFont {
  if (fonts.arabic && hasArabicScript(text)) return bold ? (fonts.arabicBold ?? fonts.arabic) : fonts.arabic;
  return bold ? fonts.latinBold : fonts.latin;
}

/** Anything the chosen font cannot encode becomes "?" (never throws). */
export function drawable(text: string, font: PDFFont): string {
  let out = '';
  for (const ch of String(text ?? '').replace(/\s+/g, ' ')) {
    try { font.encodeText(ch); out += ch; } catch { out += '?'; }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Mixed-script lines. One font cannot draw "Holder: فاطمہ احمد 2027": Latin letters need Helvetica, Urdu needs the Arabic font, and
// the order on the page follows the first strong letter (a right-to-left line lists its pieces from the right). The line is cut into
// runs, each run is drawn with its own font, and numbers stay left-to-right as written.
// ---------------------------------------------------------------------------------------------------------------------

type RunKind = 'ar' | 'num' | 'lat' | 'neu';
interface Run { kind: RunKind; text: string }

const DIGIT = /[0-9\u0660-\u0669\u06F0-\u06F9]/;
const NEUTRAL = /[\s.,:;!?'"()[\]\-\u2013\u2014/\\|*+&@#%_=<>]/;
const AR_LETTER = /[\u0600-\u065F\u066A-\u06EF\u06FA-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

function kindOf(ch: string): RunKind {
  if (DIGIT.test(ch)) return 'num';
  if (AR_LETTER.test(ch)) return 'ar';
  if (NEUTRAL.test(ch)) return 'neu';
  return 'lat';
}

/** Cuts a line into runs in reading (logical) order. Spaces and punctuation inside an Arabic phrase stay with it. */
export function splitRuns(text: string): Run[] {
  const raw: Run[] = [];
  for (const ch of String(text ?? '').replace(/\s+/g, ' ')) {
    const kind = kindOf(ch);
    const last = raw[raw.length - 1];
    if (last && last.kind === kind) last.text += ch; else raw.push({ kind, text: ch });
  }
  const out: Run[] = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    if (r.kind === 'neu') {
      const before = [...raw.slice(0, i)].reverse().find((x) => x.kind !== 'neu');
      const after = raw.slice(i + 1).find((x) => x.kind !== 'neu');
      if (before?.kind === 'ar' && after?.kind === 'ar') { r.kind = 'ar'; }
    }
    const last = out[out.length - 1];
    if (last && last.kind === r.kind) last.text += r.text; else out.push({ ...r });
  }
  return out;
}

/** Right-to-left when the first letter is Arabic-script, left-to-right otherwise. */
export function isRtlLine(text: string): boolean {
  for (const ch of String(text ?? '')) {
    const k = kindOf(ch);
    if (k === 'ar') return true;
    if (k === 'lat') return false;
  }
  return false;
}

interface Piece { text: string; font: PDFFont; width: number; perChar: boolean }

function piecesFor(text: string, fonts: PdfFonts, bold: boolean, size: number): Piece[] {
  const arabic = fonts.arabic ? (bold ? (fonts.arabicBold ?? fonts.arabic) : fonts.arabic) : null;
  const latin = bold ? fonts.latinBold : fonts.latin;
  const runs = splitRuns(text);
  const ordered = isRtlLine(text) ? [...runs].reverse() : runs;
  return ordered.map((r) => {
    const font = (r.kind === 'ar' || (r.kind === 'num' && /[\u0660-\u0669\u06F0-\u06F9]/.test(r.text))) && arabic ? arabic : latin;
    const t = drawable(r.text, font);
    // digits are drawn one by one so their order never flips; letters go through the font's own shaping as a whole run
    const perChar = r.kind === 'num';
    const width = perChar ? [...t].reduce((w, c) => w + font.widthOfTextAtSize(c, size), 0) : font.widthOfTextAtSize(t, size);
    return { text: t, font, width, perChar };
  });
}

export function lineWidth(text: string, fonts: PdfFonts, bold: boolean, size: number): number {
  return piecesFor(text, fonts, bold, size).reduce((w, p) => w + p.width, 0);
}

/** Cuts the END of `text` with "..." until the line fits `maxWidth`. */
export function fitLine(text: string, fonts: PdfFonts, bold: boolean, size: number, maxWidth: number): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (lineWidth(t, fonts, bold, size) <= maxWidth) return t;
  let cut = [...t];
  while (cut.length > 1 && lineWidth(`${cut.join('')}...`, fonts, bold, size) > maxWidth) cut = cut.slice(0, -1);
  return `${cut.join('')}...`;
}

interface DrawTarget { drawText(text: string, o: { x: number; y: number; size: number; font: PDFFont; color?: any }): void }

/** Draws one (possibly mixed-script) line centred on `centerX`; a line wider than `maxWidth` is cut with "...". */
export function drawCenteredLine(page: DrawTarget, text: string, o: { centerX: number; y: number; size: number; fonts: PdfFonts; bold?: boolean; color?: any; maxWidth?: number }): void {
  const bold = !!o.bold;
  const line = o.maxWidth ? fitLine(text, o.fonts, bold, o.size, o.maxWidth) : String(text ?? '');
  const pieces = piecesFor(line, o.fonts, bold, o.size);
  let x = o.centerX - pieces.reduce((w, p) => w + p.width, 0) / 2;
  for (const p of pieces) {
    if (p.perChar) {
      for (const c of [...p.text]) { page.drawText(c, { x, y: o.y, size: o.size, font: p.font, color: o.color }); x += p.font.widthOfTextAtSize(c, o.size); }
    } else if (p.text) {
      page.drawText(p.text, { x, y: o.y, size: o.size, font: p.font, color: o.color });
      x += p.width;
    }
  }
}
