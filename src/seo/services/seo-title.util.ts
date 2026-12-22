/**
 * The one rule for a storefront page title (Shopify behaviour), used by every page the crawler document builds:
 * - the seller's own SEO title is used exactly as written;
 * - otherwise the page name gets the store name behind it: "Page – Store";
 * - a page with no name of its own, or whose name already is the store name, is just the store name.
 * The browser side (`useStorefrontSeo`) follows the same rule, so the title a crawler reads and the one a visitor sees match.
 */
export function composeSeoTitle(explicit: string | null | undefined, pageName: string | null | undefined, storeName: string | null | undefined): string {
  const own = (explicit ?? '').trim();
  if (own) return own;
  const name = (pageName ?? '').trim();
  const store = (storeName ?? '').trim();
  if (!name) return store;
  if (!store || name === store) return name;
  return `${name} – ${store}`;
}
