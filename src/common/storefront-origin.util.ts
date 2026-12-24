/* eslint-disable prettier/prettier */
const PLATFORM_ORIGIN = 'https://solvexo.store';

/** The address visitors use for a store: its primary custom domain when it has one, else `<slug>.solvexo.store`. */
export function storefrontOrigin(store: { primaryDomain?: string | null; slug?: string | null }): string {
  const domain = store.primaryDomain?.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
  if (domain && /^[a-z0-9.-]+(?::\d+)?$/.test(domain)) return `https://${domain}`;
  return store.slug ? `https://${store.slug}.solvexo.store` : PLATFORM_ORIGIN;
}
