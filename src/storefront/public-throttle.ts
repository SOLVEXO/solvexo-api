/**
 * Rate limit for anonymous storefront READS (store, theme, pages, collections, products, markets). One page load fires a
 * dozen of these and many visitors share one IP (offices, mobile carriers), so the platform-wide 100 requests per minute per
 * IP would block real shoppers. Writes, login, payment and every authenticated route keep their own, tighter limits.
 */
export const PUBLIC_BROWSE_LIMIT = { default: { limit: 300, ttl: 60_000 } };

/**
 * Shopify-shaped public JSON (`/products.json`, `/products/<handle>.json`, `/collections.json`, `/cart.js`). Detection tools and price
 * checkers need a request or two; a scraper copying a whole catalogue needs thousands. 60 per minute per visitor IP AND per store
 * (so one scraper on store A never blocks a detector looking at store B). Responses are also cached by the CDN for 5 minutes.
 */
export const CATALOG_JSON_LIMIT = {
  default: {
    limit: 60,
    ttl: 60_000,
    getTracker: (req: any) => `catalog-json:${String(req?.query?.host ?? req?.headers?.['x-forwarded-host'] ?? req?.headers?.host ?? '').split(',')[0].trim().toLowerCase()}:${String(req?.ip ?? '')}`,
  },
};
