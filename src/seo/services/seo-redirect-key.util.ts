/**
 * The form two paths are compared in: query and #hash dropped, %-escapes decoded, doubled slashes collapsed, no trailing slash,
 * lower case. A full https:// address is reduced to its path. "/Shop/Old-Page/?ref=x" and "/shop/old-page" give the same key.
 */
export function redirectKey(input: string): string {
  let value = String(input ?? '').trim();
  if (/^https?:\/\//i.test(value)) {
    try { value = new URL(value).pathname; } catch { /* keep as is */ }
  }
  value = value.replace(/[?#].*$/, '');
  try { value = decodeURIComponent(value); } catch { /* keep the raw text */ }
  if (!value.startsWith('/')) value = `/${value}`;
  value = value.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return (value || '/').toLowerCase();
}
