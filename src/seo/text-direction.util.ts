/** Languages written right to left (same list as the web app's `utils/languages.ts`). */
const RTL_LANGUAGES = new Set(['ur', 'ar', 'fa', 'he', 'ps', 'sd', 'yi', 'dv', 'ug']);

export function textDirection(language: string | null | undefined): 'rtl' | 'ltr' {
  return RTL_LANGUAGES.has(String(language ?? '').toLowerCase()) ? 'rtl' : 'ltr';
}
