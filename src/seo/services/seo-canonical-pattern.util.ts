import { BadRequestException } from '@nestjs/common';

const MAX_PATTERN_LENGTH = 200;
const SEGMENT = /^(?::[A-Za-z][A-Za-z0-9_]*|[A-Za-z0-9._~%-]+)$/;

/**
 * Cleans the address pattern of a canonical rule: leading "/", no query or #hash, no doubled or trailing slash, and every part is
 * either a fixed word ("collections") or a placeholder (":handle") that matches any single word.
 * Throws a plain-language error for anything that could never match a page.
 */
export function normalizeCanonicalPattern(input: string): string {
  let value = String(input ?? '').trim();
  if (!value) throw new BadRequestException('Write the page address this rule is for, for example /collections/:handle.');
  if (/^https?:\/\//i.test(value)) throw new BadRequestException('Write only the page path, for example /collections/:handle, not a full web address.');
  value = value.replace(/[?#].*$/, '');
  if (!value.startsWith('/')) value = `/${value}`;
  value = value.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  if (value.length > MAX_PATTERN_LENGTH) throw new BadRequestException(`The page address is too long (the limit is ${MAX_PATTERN_LENGTH} characters).`);
  const parts = value.split('/').filter(Boolean);
  for (const part of parts) {
    if (part.includes('*')) throw new BadRequestException('Wildcards (*) are not supported. Use a placeholder such as :handle to match one word of the address.');
    if (!SEGMENT.test(part)) throw new BadRequestException(`"${part}" is not allowed in a page address. Use letters, numbers, - . _ ~ or a placeholder such as :handle.`);
  }
  return value;
}

/** Same address in the form pages are compared in: no query or #hash, no trailing slash, lower case. */
export function canonicalPathKey(path: string): string {
  const value = String(path ?? '').replace(/[?#].*$/, '').replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return (value.startsWith('/') ? value : `/${value}`).toLowerCase() || '/';
}

/** Does the page path fit the rule's pattern? Placeholders (:name) match exactly one part; fixed words ignore case. */
export function matchesCanonicalPattern(path: string, pattern: string): boolean {
  const patternParts = canonicalPathKey(pattern).split('/').filter(Boolean);
  const pathParts = canonicalPathKey(path).split('/').filter(Boolean);
  if (patternParts.length !== pathParts.length) return false;
  return patternParts.every((part, i) => part.startsWith(':') || part === pathParts[i]);
}

/** Higher = more specific: more fixed words win over placeholders, so "/collections/sale" beats "/collections/:handle". */
export function patternSpecificity(pattern: string): number {
  const parts = canonicalPathKey(pattern).split('/').filter(Boolean);
  return parts.filter((p) => !p.startsWith(':')).length * 100 + parts.length;
}
