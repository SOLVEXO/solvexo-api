/* eslint-disable prettier/prettier */
/** Typo tolerance for storefront search, Shopify's rule: one letter missing, extra or wrong, or two neighbouring letters swapped. */
import { norm } from './search-discovery.util';

/** Shorter words are left alone: one edit on three letters matches unrelated words. */
export const MIN_TYPO_LENGTH = 4;
const MAX_QUERY_WORDS = 8;
const MAX_FIXES_PER_WORD = 3;
export const MAX_VOCABULARY = 30_000;

/** Adds the words of some store text (HTML allowed) to the vocabulary. */
export function addWords(vocabulary: Set<string>, text: unknown): void {
  if (vocabulary.size >= MAX_VOCABULARY) return;
  const plain = norm(String(text ?? '').replace(/<[^>]*>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' '));
  for (const w of plain.split(/[^\p{L}\p{M}\p{N}]+/u)) {
    if (w.length >= 3 && w.length <= 40) vocabulary.add(w);
    if (vocabulary.size >= MAX_VOCABULARY) return;
  }
}

export function isOneTypoAway(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  return long.slice(i + 1) === short.slice(i);
}

/**
 * Corrected spellings of the whole query (the typed one is not repeated). A word the store's text already contains, a short word
 * and a word with digits (model numbers) are never changed; search syntax (quotes, `field:`) switches correction off.
 */
export function correctedQueries(vocabulary: Set<string>, query: string, cap = 6): string[] {
  const q = norm(query);
  if (!q || /["':]/.test(q) || !vocabulary.size) return [];
  const words = q.split(' ');
  if (words.length > MAX_QUERY_WORDS) return [];
  let all: string[][] = [[]];
  let changed = false;
  for (const word of words) {
    let options = [word];
    if (word.length >= MIN_TYPO_LENGTH && !/\p{N}/u.test(word) && !vocabulary.has(word)) {
      const close: string[] = [];
      let partial = false;
      for (const known of vocabulary) {
        if (known.includes(word)) { partial = true; break; }
        if (known.length >= 3 && isOneTypoAway(word, known)) close.push(known);
      }
      if (!partial && close.length) { options = close.slice(0, MAX_FIXES_PER_WORD); changed = true; }
    }
    all = all.flatMap((head) => options.map((o) => [...head, o])).slice(0, cap);
  }
  return changed ? all.map((w) => w.join(' ')) : [];
}
