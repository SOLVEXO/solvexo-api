/* eslint-disable prettier/prettier */
/**
 * Old WordPress links → redirects to the new pages (pure). WordPress URLs are whatever the site's permalink settings
 * made them, so the old path is the one the site itself reported (product `permalink`, page/post `link`), kept on the
 * id link; the new path is the storefront's (see shopify-switchover's solvexoPath).
 */
import { MovedRecordSlugs } from '../common/store-move/store-move-switchover';
import { redirectKey } from '../seo/services/seo-redirects.service';
import { solvexoPath } from '../shopify-migration/shopify-switchover';

/** Redirects to create: old path → new path, skipping any that would point at itself (same path, any case or slash). */
export function wooRedirectPairs(rows: MovedRecordSlugs[]) {
  const out: { source: string; destination: string }[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const source = r.handle && r.handle.startsWith('/') && r.handle !== '/' ? r.handle.replace(/\/+$/, '') : null;
    const destination = r.slug ? solvexoPath(r.kind, r.slug, r.blogSlug) : null;
    if (!source || !destination) continue;
    const key = redirectKey(source);
    if (key === '/' || key === redirectKey(destination) || seen.has(key)) continue;
    seen.add(key);
    out.push({ source, destination });
  }
  return out;
}
