import { randomInt } from 'crypto';

/**
 * Barcodes — pure helpers (no database).
 *
 *  · GS1 check digit (EAN-13 / EAN-8 / UPC-A all use the same weighting from the right: 3,1,3,1…).
 *  · `validateBarcode`: what a person may TYPE in. 13 / 12 / 8 digits must carry a correct GS1 check digit (a wrong digit is a typo that no scanner
 *    would ever read back); anything else is free Code 128 text (printable ASCII). Used by the till's catalog routes; the dashboard keeps its own
 *    (free text) rule, so nothing existing changes for the storefront.
 *  · `generateInStoreEan13`: an EAN-13 in the GS1 "restricted circulation / in-store" range (prefix 20–29) — numbers the GS1 system promises never to
 *    assign to a manufacturer, so a store can mint its own without clashing with anything printed on a product by its maker.
 */
export type BarcodeKind = 'ean13' | 'ean8' | 'upca' | 'code128';

/** Longest value stored (matches PRODUCT_LIMITS.barcodeMax) — kept here so the util has no Nest dependency. */
export const BARCODE_MAX_LENGTH = 64;

export function gs1CheckDigit(body: string): number {
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    const d = body.charCodeAt(body.length - 1 - i) - 48;
    sum += i % 2 === 0 ? d * 3 : d;
  }
  return (10 - (sum % 10)) % 10;
}

export function isValidGs1(code: string): boolean {
  return /^\d+$/.test(code) && (code.length === 13 || code.length === 12 || code.length === 8) && gs1CheckDigit(code.slice(0, -1)) === code.charCodeAt(code.length - 1) - 48;
}

export type BarcodeCheck =
  | { ok: true; value: string; kind: BarcodeKind }
  | { ok: false; code: 'BARCODE_EMPTY' | 'BARCODE_TOO_LONG' | 'BARCODE_BAD_CHARACTERS' | 'BARCODE_BAD_CHECK_DIGIT'; message: string; expectedCheckDigit?: number };

export function validateBarcode(raw: unknown): BarcodeCheck {
  const value = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
  if (!value) return { ok: false, code: 'BARCODE_EMPTY', message: 'Enter a barcode.' };
  if (value.length > BARCODE_MAX_LENGTH) return { ok: false, code: 'BARCODE_TOO_LONG', message: `A barcode can be at most ${BARCODE_MAX_LENGTH} characters.` };
  if (!/^[\x20-\x7E]+$/.test(value)) return { ok: false, code: 'BARCODE_BAD_CHARACTERS', message: 'Use letters, digits and common symbols only (a barcode cannot hold other scripts).' };
  const kind: BarcodeKind | null = /^\d+$/.test(value) ? (value.length === 13 ? 'ean13' : value.length === 12 ? 'upca' : value.length === 8 ? 'ean8' : null) : null;
  if (!kind) return { ok: true, value, kind: 'code128' };
  const expected = gs1CheckDigit(value.slice(0, -1));
  if (expected !== value.charCodeAt(value.length - 1) - 48) {
    const label = kind === 'ean13' ? 'EAN-13' : kind === 'upca' ? 'UPC-A' : 'EAN-8';
    return { ok: false, code: 'BARCODE_BAD_CHECK_DIGIT', expectedCheckDigit: expected, message: `That is not a valid ${label}: the last digit should be ${expected}. Check for a typo, or use a different (non-numeric or other-length) code.` };
  }
  return { ok: true, value, kind };
}

/** Prefixes 21 / 22 / 23 are RESERVED for weighing-scale barcodes (price- / weight-embedded, L7): our generator never produces them. */
export const SCALE_RESERVED_PREFIXES = ['21', '22', '23'];
export function isScaleReservedPrefix(code: string): boolean {
  return SCALE_RESERVED_PREFIXES.includes(String(code).slice(0, 2));
}

/** `2` + 11 random digits + check digit → prefix 20 or 24–29 (21–23 are reserved for scales). [rand] is injectable for tests; the default is cryptographically random. */
export function generateInStoreEan13(rand: (maxExclusive: number) => number = (m) => randomInt(0, m)): string {
  const digits = String(rand(100_000_000_000)).padStart(11, '0');
  const second = '123'.includes(digits[0]) ? String(Number(digits[0]) + 3) : digits[0]; // 1→4, 2→5, 3→6
  const body = '2' + second + digits.slice(1);
  return body + gs1CheckDigit(body);
}

export function isInStoreEan13(code: string): boolean {
  return /^2\d{12}$/.test(code) && isValidGs1(code);
}
