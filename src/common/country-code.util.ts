/**
 * Addresses save the country's English NAME ("Pakistan", picked from the list); settings such as "free shipping only to
 * these countries" hold ISO codes ("PK"). This turns either form into the code.
 */
let byName: Map<string, string> | null = null;

export function toCountryCode(value: string | null | undefined): string | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (/^[A-Za-z]{2}$/.test(text)) return text.toUpperCase();
  if (!byName) {
    byName = new Map();
    const names = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const a of letters) {
      for (const b of letters) {
        const name = names.of(a + b);
        if (name && !byName.has(name.toLowerCase())) byName.set(name.toLowerCase(), a + b);
      }
    }
  }
  return byName.get(text.toLowerCase()) ?? null;
}
