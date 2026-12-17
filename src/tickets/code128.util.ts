/**
 * Code 128 (subset B) barcode, drawn without any library. Door staff scan it with a USB scanner or a phone camera;
 * the scanner types the ticket code, which is exactly what the check-in box already accepts.
 *
 * Each entry is the width of 3 bars and 3 spaces (bar first) in modules; the stop pattern has 7 elements.
 * `code128.util.spec.ts` checks the structure of the table (11 modules, even bar total, all distinct) and the
 * well-known patterns of Start B, Stop, 0, 1, 2.
 */
const PATTERNS: string[] = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];
const START_B = 104;
const STOP = 106;

export const CODE128_PATTERNS = PATTERNS;

/** True when every character can be written in subset B (printable ASCII). */
export const canEncodeCode128B = (text: string): boolean => text.length > 0 && /^[\x20-\x7e]+$/.test(text);

/** Module widths of the whole symbol, alternating bar, space, bar... (starts with a bar; includes the quiet-zone-free stop bar). */
export function code128Widths(text: string): number[] {
  if (!canEncodeCode128B(text)) throw new Error('Code 128 subset B holds printable ASCII only');
  const values = [START_B];
  let sum = START_B;
  for (let i = 0; i < text.length; i++) {
    const v = text.charCodeAt(i) - 32;
    values.push(v);
    sum += v * (i + 1);
  }
  values.push(sum % 103, STOP);
  return values.flatMap((v) => PATTERNS[v].split('').map(Number));
}

/** Same symbol as bars to draw: x offsets and widths in modules (spaces are simply gaps). */
export function code128Bars(text: string): { x: number; w: number }[] {
  const widths = code128Widths(text);
  const bars: { x: number; w: number }[] = [];
  let x = 0;
  widths.forEach((w, i) => {
    if (i % 2 === 0) bars.push({ x, w });
    x += w;
  });
  return bars;
}

export const code128TotalModules = (text: string): number => code128Widths(text).reduce((a, b) => a + b, 0);
