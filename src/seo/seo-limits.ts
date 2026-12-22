/**
 * The ONE table of search-listing text limits. Everything that checks, cuts or shows a page title /
 * meta description reads it (DTOs, the audit, AI suggestions, migrations). The web copy is
 * `solvexo-web/src/utils/seoLimits.ts`: keep the two equal.
 *  - `ideal`: what search results usually show in full; the audit and the form counter warn above it.
 *  - `max`: the most the store accepts (same as Shopify's 70 / 320).
 */
export const SEO_LIMITS = {
  title: { ideal: 60, max: 70 },
  description: { ideal: 160, max: 320 },
} as const;
