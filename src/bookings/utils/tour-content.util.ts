/** What a trip or class page tells customers before they book: the day-by-day plan and what is / is not in the price. */
export interface ItineraryDay { title: string; text: string }
export const MAX_ITINERARY_DAYS = 30;
export const MAX_LIST_ITEMS = 20;

const clip = (v: unknown, n: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

export function normalizeItinerary(input: unknown): ItineraryDay[] {
  if (!Array.isArray(input)) return [];
  const out: ItineraryDay[] = [];
  for (const raw of input.slice(0, MAX_ITINERARY_DAYS)) {
    const title = clip((raw as any)?.title, 80);
    const text = String((raw as any)?.text ?? '').replace(/\r/g, '').trim().slice(0, 1500);
    if (!title && !text) continue; // an empty row is just dropped
    out.push({ title, text });
  }
  return out;
}

export function normalizeBulletList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  for (const raw of input) {
    const s = clip(raw, 120);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= MAX_LIST_ITEMS) break;
  }
  return out;
}
