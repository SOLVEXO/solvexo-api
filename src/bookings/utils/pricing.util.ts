/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';

/**
 * ONE place that turns "what the customer picked" into a price. Pure: no database.
 *
 * A booking has a SUBTOTAL (service price or the price options, plus add-ons, times the people: computed by the caller exactly as before)
 * and PRICE RULES the seller added: weekend / peak season / evening surcharges, off-peak discounts, a last-minute (urgent) surcharge.
 * Every rule whose conditions ALL match is applied; percentages add up (+20% weekend and +10% peak = +30%), flat amounts are added to the
 * booking once. The result never goes below zero. The same function prices the booking, the quote the customer sees before booking,
 * and the seller's own bookings, so they can never disagree.
 */
export type PriceRuleKind = 'surcharge' | 'discount';

export interface PriceRuleWhen {
  /** 0 = Sunday ... 6 = Saturday, of the appointment's day in the store's own calendar. */
  weekdays?: number[];
  /** Calendar dates, inclusive ("YYYY-MM-DD"). With `yearly` only month and day count (a season that repeats every year, may cross New Year). */
  from?: string;
  to?: string;
  yearly?: boolean;
  /** The appointment starts from this time (inclusive) until this time (exclusive), "HH:mm". timeFrom > timeTo crosses midnight. */
  timeFrom?: string;
  timeTo?: string;
  /** Booked with fewer than this many hours left before the start (the urgent / last-minute rule). */
  withinHours?: number;
}

export interface PriceRule {
  id: string;
  label: string;
  kind: PriceRuleKind;
  /** Percent of the subtotal. */
  percent?: number;
  /** Flat amount added to (surcharge) or taken off (discount) the whole booking. */
  amount?: number;
  when: PriceRuleWhen;
}

export interface PriceAdjustment { id: string; label: string; amount: number }

export interface PriceQuote {
  subtotal: number;
  adjustments: PriceAdjustment[];
  total: number;
}

export const MAX_PRICE_RULES = 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Does the rule's date window contain this day? */
function inDateWindow(w: PriceRuleWhen, day: string): boolean {
  if (!w.from && !w.to) return true;
  if (w.yearly) {
    const md = day.slice(5); const f = (w.from ?? '0000-01-01').slice(5); const t = (w.to ?? '0000-12-31').slice(5);
    return f <= t ? md >= f && md <= t : md >= f || md <= t; // wraps over New Year
  }
  if (w.from && day < w.from) return false;
  if (w.to && day > w.to) return false;
  return true;
}

function inTimeWindow(w: PriceRuleWhen, hhmm: string): boolean {
  if (!w.timeFrom && !w.timeTo) return true;
  const from = w.timeFrom ?? '00:00'; const to = w.timeTo ?? '24:00';
  return from <= to ? hhmm >= from && hhmm < to : hhmm >= from || hhmm < to;
}

/** True when EVERY condition the rule has holds for this booking. */
export function ruleMatches(rule: PriceRule, ctx: { day: string; startTime: string; hoursUntilStart: number }): boolean {
  const w = rule.when ?? {};
  if (w.weekdays?.length) {
    const wd = new Date(`${ctx.day}T00:00:00.000Z`).getUTCDay();
    if (!w.weekdays.includes(wd)) return false;
  }
  if (!inDateWindow(w, ctx.day)) return false;
  if (!inTimeWindow(w, ctx.startTime)) return false;
  if (typeof w.withinHours === 'number' && !(ctx.hoursUntilStart >= 0 && ctx.hoursUntilStart < w.withinHours)) return false;
  return true;
}

export function applyPriceRules(
  subtotal: number,
  rules: PriceRule[] | undefined | null,
  ctx: { day: string; startTime: string; hoursUntilStart: number },
): PriceQuote {
  const base = round2(Math.max(0, Number(subtotal) || 0));
  const adjustments: PriceAdjustment[] = [];
  for (const rule of rules ?? []) {
    if (!ruleMatches(rule, ctx)) continue;
    const sign = rule.kind === 'discount' ? -1 : 1;
    const amount = round2(sign * (((Number(rule.percent) || 0) / 100) * base + (Number(rule.amount) || 0)));
    if (amount !== 0) adjustments.push({ id: rule.id, label: rule.label, amount });
  }
  const total = round2(Math.max(0, base + adjustments.reduce((n, a) => n + a.amount, 0)));
  return { subtotal: base, adjustments, total };
}

/** Validates what the seller typed. Throws a readable 400. */
export function normalizePriceRules(input: unknown): PriceRule[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new BadRequestException('Price rules must be a list.');
  if (input.length > MAX_PRICE_RULES) throw new BadRequestException(`Use at most ${MAX_PRICE_RULES} price rules.`);
  const out: PriceRule[] = [];
  input.forEach((raw: any, i: number) => {
    const n = i + 1;
    const label = String(raw?.label ?? '').trim().slice(0, 60);
    if (!label) throw new BadRequestException(`Price rule ${n} needs a name, for example "Weekend".`);
    const kind: PriceRuleKind = raw?.kind === 'discount' ? 'discount' : 'surcharge';
    const percent = raw?.percent === undefined || raw?.percent === null || raw?.percent === '' ? 0 : Number(raw.percent);
    const amount = raw?.amount === undefined || raw?.amount === null || raw?.amount === '' ? 0 : Number(raw.amount);
    if (!Number.isFinite(percent) || percent < 0 || percent > (kind === 'discount' ? 100 : 300)) throw new BadRequestException(`Price rule "${label}": the percentage must be between 0 and ${kind === 'discount' ? 100 : 300}.`);
    if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000) throw new BadRequestException(`Price rule "${label}": the amount must be between 0 and 1,000,000.`);
    if (percent === 0 && amount === 0) throw new BadRequestException(`Price rule "${label}" needs a percentage or an amount.`);
    const w = raw?.when ?? {};
    const when: PriceRuleWhen = {};
    if (Array.isArray(w.weekdays) && w.weekdays.length) {
      const wd = [...new Set(w.weekdays.map((x: unknown) => Number(x)))] as number[];
      if (wd.some((x) => !Number.isInteger(x) || x < 0 || x > 6)) throw new BadRequestException(`Price rule "${label}": days must be Sunday to Saturday.`);
      if (wd.length < 7) when.weekdays = wd.sort();
    }
    for (const k of ['from', 'to'] as const) {
      if (w[k]) {
        if (!DATE.test(String(w[k])) || isNaN(new Date(`${w[k]}T00:00:00Z`).getTime())) throw new BadRequestException(`Price rule "${label}": use a real date.`);
        when[k] = String(w[k]);
      }
    }
    if (when.from && when.to && !w.yearly && when.from > when.to) throw new BadRequestException(`Price rule "${label}": the end date is before the start date.`);
    if (w.yearly && (when.from || when.to)) when.yearly = true;
    for (const k of ['timeFrom', 'timeTo'] as const) {
      if (w[k]) { if (!TIME.test(String(w[k]))) throw new BadRequestException(`Price rule "${label}": use a time like 18:00.`); when[k] = String(w[k]); }
    }
    if (w.withinHours !== undefined && w.withinHours !== null && w.withinHours !== '') {
      const h = Number(w.withinHours);
      if (!Number.isInteger(h) || h < 1 || h > 720) throw new BadRequestException(`Price rule "${label}": the last-minute window must be 1 to 720 hours.`);
      when.withinHours = h;
    }
    if (!when.weekdays && !when.from && !when.to && !when.timeFrom && !when.timeTo && when.withinHours === undefined) {
      throw new BadRequestException(`Price rule "${label}" needs a condition: days, dates, times or a last-minute window.`);
    }
    out.push({ id: String(raw?.id || `r${i + 1}${Math.random().toString(36).slice(2, 6)}`).slice(0, 24), label, kind, ...(percent ? { percent } : {}), ...(amount ? { amount } : {}), when });
  });
  return out;
}
