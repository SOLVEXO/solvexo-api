import { readFileSync } from 'fs';
import { join } from 'path';
import fontkit from '@pdf-lib/fontkit';
// fontkit's Indic shaper (Hindi, Marathi, Nepali) is compiled with generators and needs this runtime to exist
import 'regenerator-runtime/runtime';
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

/** Other scripts Helvetica cannot draw. Noto fonts (SIL Open Font License) are embedded only when a text really needs them. */
export type ScriptKey = 'sans' | 'deva' | 'thai' | 'sc' | 'jp' | 'kr';
const SCRIPT_FILES: Record<ScriptKey, { regular: string; bold: string }> = {
  sans: { regular: 'NotoSans-Regular.ttf', bold: 'NotoSans-Bold.ttf' }, // Latin Extended, Greek, Cyrillic
  deva: { regular: 'NotoSansDevanagari-Regular.ttf', bold: 'NotoSansDevanagari-Bold.ttf' }, // Hindi, Marathi, Nepali
  thai: { regular: 'NotoSansThai-Regular.ttf', bold: 'NotoSansThai-Bold.ttf' },
  sc: { regular: 'NotoSansSC-Regular.otf', bold: 'NotoSansSC-Regular.otf' }, // Chinese (one weight)
  jp: { regular: 'NotoSansJP-Regular.otf', bold: 'NotoSansJP-Regular.otf' },
  kr: { regular: 'NotoSansKR-Regular.otf', bold: 'NotoSansKR-Regular.otf' },
};
const SANS_RANGE = /[\u0100-\u024F\u0370-\u03FF\u0400-\u052F\u1E00-\u1FFF\u2C60-\u2C7F\uA720-\uA7FF]/;
const DEVA_RANGE = /[\u0900-\u097F]/;
const THAI_RANGE = /[\u0E00-\u0E7F]/;
const KANA_RANGE = /[\u3040-\u30FF]/;
const HANGUL_RANGE = /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7AF]/;
const HAN_RANGE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

/** Which extra font a single character needs (null = none). `cjk` is the CJK font chosen for the whole line. */
function scriptOfChar(ch: string, cjk: ScriptKey): ScriptKey | null {
  if (SANS_RANGE.test(ch)) return 'sans';
  if (DEVA_RANGE.test(ch)) return 'deva';
  if (THAI_RANGE.test(ch)) return 'thai';
  if (KANA_RANGE.test(ch) || HANGUL_RANGE.test(ch) || HAN_RANGE.test(ch)) return cjk;
  return null;
}

/** The CJK font for a line: kana means Japanese, hangul Korean, Han characters alone Chinese. */
function cjkFontOf(text: string): ScriptKey {
  if (KANA_RANGE.test(text)) return 'jp';
  if (HANGUL_RANGE.test(text)) return 'kr';
  return 'sc';
}

/** Scripts (beyond Arabic) that these texts need. */
export function scriptsNeeded(texts: string[]): ScriptKey[] {
  const out = new Set<ScriptKey>();
  for (const raw of texts) {
    const t = String(raw ?? '');
    const cjk = cjkFontOf(t);
    for (const ch of t) { const k = scriptOfChar(ch, cjk); if (k) out.add(k); }
  }
  return [...out];
}

export interface PdfFonts {
  latin: PDFFont;
  latinBold: PDFFont;
  /** null when the Arabic-script font could not be loaded (the PDF then falls back to "?" for those characters, never fails). */
  arabic: PDFFont | null;
  arabicBold: PDFFont | null;
  /** Fonts for other scripts, present only for the scripts asked for. */
  extra?: Partial<Record<ScriptKey, { regular: PDFFont; bold: PDFFont }>>;
}

const scriptBytes = new Map<string, Buffer>();
function scriptFile(name: string): Buffer {
  let b = scriptBytes.get(name);
  if (!b) { b = fontFile(name); scriptBytes.set(name, b); }
  return b;
}

/**
 * Embeds Helvetica plus only what is needed, so a Latin-only PDF stays small. `need` is true/false for the Arabic-script font (older callers),
 * or the list of texts the PDF will draw: then the Arabic font and every other script font those texts use are embedded.
 */
export async function embedPdfFonts(pdf: PDFDocument, need: boolean | string[]): Promise<PdfFonts> {
  const texts = Array.isArray(need) ? need.map((x) => String(x ?? '')) : [];
  const needArabic = Array.isArray(need) ? texts.some(hasArabicScript) : need;
  const fonts = await embedBase(pdf, needArabic);
  const scripts = scriptsNeeded(texts);
  if (scripts.length) {
    fonts.extra = {};
    pdf.registerFontkit(fontkit);
    for (const k of scripts) {
      try {
        const f = SCRIPT_FILES[k];
        const regular = await pdf.embedFont(scriptFile(f.regular), { subset: true });
        const bold = f.bold === f.regular ? regular : await pdf.embedFont(scriptFile(f.bold), { subset: true });
        fonts.extra[k] = { regular, bold };
      } catch { /* that script falls back to "?" - the PDF is still made */ }
    }
  }
  return fonts;
}

async function embedBase(pdf: PDFDocument, needArabic: boolean): Promise<PdfFonts> {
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

/** Splits a text run into stretches that each use one font: Helvetica where it can, else the script font of that character. */
function fontGroups(text: string, fonts: PdfFonts, bold: boolean, latin: PDFFont, cjk: ScriptKey): { text: string; font: PDFFont }[] {
  if (!fonts.extra) return [{ text, font: latin }];
  const out: { text: string; font: PDFFont }[] = [];
  for (const ch of text) {
    let font = latin;
    try { latin.encodeText(ch); } catch {
      const k = scriptOfChar(ch, cjk);
      const pair = k ? fonts.extra[k] : undefined;
      if (pair) font = bold ? pair.bold : pair.regular;
    }
    const last = out[out.length - 1];
    if (last && last.font === font) last.text += ch; else out.push({ text: ch, font });
  }
  return out;
}

function piecesFor(text: string, fonts: PdfFonts, bold: boolean, size: number): Piece[] {
  const arabic = fonts.arabic ? (bold ? (fonts.arabicBold ?? fonts.arabic) : fonts.arabic) : null;
  const latin = bold ? fonts.latinBold : fonts.latin;
  const runs = splitRuns(text);
  const ordered = isRtlLine(text) ? [...runs].reverse() : runs;
  const cjk = cjkFontOf(text);
  return ordered.flatMap((r): Piece[] => {
    const arabicRun = (r.kind === 'ar' || (r.kind === 'num' && /[\u0660-\u0669\u06F0-\u06F9]/.test(r.text))) && arabic;
    const groups = arabicRun ? [{ text: r.text, font: arabic as PDFFont }] : fontGroups(r.text, fonts, bold, latin, cjk);
    return groups.map((g) => {
      const font = g.font;
      const t = drawable(g.text, font);
      // digits are drawn one by one so their order never flips; letters go through the font's own shaping as a whole run
      const perChar = r.kind === 'num';
      const width = perChar ? [...t].reduce((w, c) => w + font.widthOfTextAtSize(c, size), 0) : font.widthOfTextAtSize(t, size);
      return { text: t, font, width, perChar };
    });
  });
}

/** Characters of `text` that no embedded font can draw (they would print as "?"). Empty = the whole line is drawable. */
export function undrawableChars(text: string, fonts: PdfFonts): string[] {
  const want = [...String(text ?? '').replace(/\s+/g, ' ')];
  const got = [...piecesFor(text, fonts, false, 12).map((p) => p.text).join('')];
  return want.filter((c, i) => c !== ' ' && got[i] === '?' && c !== '?');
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
