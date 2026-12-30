/**
 * Product descriptions are saved as HTML. The Excel export shows them as plain readable text, and the import has
 * to tell "this is the same text, leave the saved formatting alone" from "the seller really changed it".
 */

const HTML_TAG = /<\/?[a-z][^>]*>/i;
const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', bull: '•',
};

const decode = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] !== '#') return NAMED[code.toLowerCase()] ?? whole;
    const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return n <= 0x10ffff ? String.fromCodePoint(n) : whole;
  });

/** One space between words, one line per line of text, no empty lines. */
const tidy = (text: string) =>
  text
    // "&bsp;" is what is left of a space code in text that lost its letter "n".
    .replace(/&n?bsp;/g, ' ')
    .split(/\r\n?|\n/)
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');

export function htmlToPlain(value: unknown): string {
  const text = String(value ?? '');
  if (!HTML_TAG.test(text)) return tidy(decode(text));
  return tidy(
    decode(
      text
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
        .replace(/\r?\n/g, ' ')
        .replace(/<li\b[^>]*>/gi, '\n• ')
        .replace(/<\/(td|th)>\s*(?=<(td|th)\b)/gi, ' | ')
        .replace(/<br\s*\/?>|<\/?(p|div|h[1-6]|ul|ol|table|tr|blockquote|section)\b[^>]*>/gi, '\n')
        .replace(/<\/?[a-z][^>]*>/gi, ''),
    ),
  );
}

const unixLines = (s: string) => s.replace(/\r\n?/g, '\n').trim();

/** True when the cell says what is already saved, either as the same HTML or as its plain text. */
export function sameDescription(cell: string, saved: unknown): boolean {
  if (unixLines(cell) === unixLines(String(saved ?? ''))) return true;
  return !HTML_TAG.test(cell) && tidy(cell) === htmlToPlain(saved);
}

/** What to save for a changed cell: plain text replacing formatted text becomes one paragraph per line. */
export function descriptionFromCell(cell: string, saved: unknown): string {
  if (HTML_TAG.test(cell) || !HTML_TAG.test(String(saved ?? ''))) return cell;
  const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return tidy(cell)
    .split('\n')
    .map((line) => `<p>${escape(line)}</p>`)
    .join('');
}
