/** Rules for a font a seller uploads: only real font files, small, with a plain family name. */

export type FontFormat = 'woff2' | 'woff' | 'ttf' | 'otf';

export const FONT_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_FONTS_PER_STORE = 24;
export const FONT_WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900] as const;
export const FONT_STYLES = ['normal', 'italic'] as const;
export type FontStyleName = (typeof FONT_STYLES)[number];

/** The kind of font the first bytes say it is (the file name and the browser's mime type are never trusted). */
export function detectFontFormat(buf: Buffer | undefined | null): FontFormat | null {
  if (!buf || buf.length < 12) return null;
  const tag = buf.subarray(0, 4).toString('latin1');
  if (tag === 'wOF2') return 'woff2';
  if (tag === 'wOFF') return 'woff';
  if (tag === 'OTTO') return 'otf';
  // TrueType: version 1.0 (00 01 00 00), or the old Apple 'true' / 'typ1' tags
  if (buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00) return 'ttf';
  if (tag === 'true' || tag === 'typ1') return 'ttf';
  return null;
}

/** A family name safe to put in CSS and in a font-family list: letters, digits, spaces, dashes, 2-60 chars. */
export function normaliseFamily(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.replace(/\s+/g, ' ').trim();
  if (v.length < 2 || v.length > 60) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9 \-]*$/.test(v)) return null;
  return v;
}

export function normaliseWeight(value: unknown): number | null {
  const n = Number(value);
  return (FONT_WEIGHTS as readonly number[]).includes(n) ? n : null;
}

export function normaliseStyle(value: unknown): FontStyleName | null {
  return (FONT_STYLES as readonly string[]).includes(value as string) ? (value as FontStyleName) : null;
}
