/* eslint-disable prettier/prettier */
/**
 * Link-preview and structured-data images must be real https addresses. A base64 `data:` value (an old logo saved inline)
 * made og:image a ~19 KB blob that Facebook, X and Google cannot use. Anything that is not an http(s) URL becomes null,
 * so the caller falls back to the next image or leaves it out.
 */
export function publicImageUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v || v.length > 2048) return null;
  return /^https?:\/\/[^\s]+$/i.test(v) ? v : null;
}

/** The first usable public image of a list, or null. */
export function firstPublicImage(values: unknown[]): string | null {
  for (const v of values) {
    const url = publicImageUrl(v);
    if (url) return url;
  }
  return null;
}
