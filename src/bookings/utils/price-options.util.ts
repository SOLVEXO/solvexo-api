/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'crypto';

/** One price a customer can pick for a service ("Adult", "Child", "Premium room", "Per hour"...). The seller names them. */
export interface ServicePriceOption { id: string; name: string; price: number; min: number; max: number }
/** What a booking stored: the option as it was when the customer booked, and how many of it. */
export interface BookingPriceLine { optionId: string; name: string; price: number; qty: number }

export const MAX_PRICE_OPTIONS = 8;
const newId = () => randomBytes(5).toString('hex');
const clip = (v: unknown, n: number) => String(v ?? '').trim().slice(0, n);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Cleans the options a seller sends: needs a name and a price of 0 or more; min/max default to 0..50. */
export function sanitizePriceOptions(raw: unknown): ServicePriceOption[] {
  if (!Array.isArray(raw)) return [];
  const out: ServicePriceOption[] = [];
  const names = new Set<string>();
  for (const o of raw.slice(0, MAX_PRICE_OPTIONS)) {
    const name = clip(o?.name, 60);
    if (!name) continue;
    const price = Number(o?.price);
    if (!(price >= 0) || price > 1_000_000) throw new BadRequestException(`The price option "${name}" needs a price of 0 or more.`);
    if (names.has(name.toLowerCase())) throw new BadRequestException(`Two price options are called "${name}". Give each one its own name.`);
    names.add(name.toLowerCase());
    const min = Math.max(0, Math.min(50, Math.floor(Number(o?.min) || 0)));
    const max = Math.max(1, Math.min(50, Math.floor(Number(o?.max) || 50)));
    if (min > max) throw new BadRequestException(`"${name}": the minimum cannot be more than the maximum.`);
    out.push({ id: /^[a-f0-9]{6,12}$/.test(String(o?.id ?? '')) ? String(o.id) : newId(), name, price: round2(price), min, max });
  }
  return out;
}

/**
 * Turns what the customer picked ({ id, qty }[]) into booking lines, checked against the service's options.
 * Returns the lines, the number of people (the sum of the quantities) and the price of the lines alone (add-ons are added by the caller).
 */
export function priceLinesFor(options: ServicePriceOption[], given: unknown): { lines: BookingPriceLine[]; people: number; base: number } {
  const picked = new Map<string, number>();
  for (const g of Array.isArray(given) ? given : []) {
    const id = String(g?.id ?? '');
    const qty = Math.floor(Number(g?.qty));
    if (!id || !Number.isFinite(qty) || qty < 0) continue;
    picked.set(id, (picked.get(id) ?? 0) + qty);
  }
  for (const id of picked.keys()) if (!options.some((o) => o.id === id)) throw new BadRequestException('One of the price options is not available any more. Please reload and try again.');
  const lines: BookingPriceLine[] = [];
  let people = 0;
  let base = 0;
  for (const o of options) {
    const qty = picked.get(o.id) ?? 0;
    if (qty === 0) {
      if (o.min > 0) throw new BadRequestException(`Please choose at least ${o.min} for "${o.name}".`);
      continue;
    }
    if (qty < o.min) throw new BadRequestException(`Please choose at least ${o.min} for "${o.name}".`);
    if (qty > o.max) throw new BadRequestException(`You can choose at most ${o.max} for "${o.name}".`);
    lines.push({ optionId: o.id, name: o.name, price: o.price, qty });
    people += qty;
    base += o.price * qty;
  }
  if (people < 1) throw new BadRequestException('Please choose at least one.');
  return { lines, people, base: round2(base) };
}
