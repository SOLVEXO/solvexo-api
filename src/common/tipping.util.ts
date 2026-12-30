import { BadRequestException } from '@nestjs/common';
import { round } from './number.util';

/** Shopify tipping: the store offers up to three percentages (and a custom amount); the whole tip is the seller's money. */
export interface TippingSettings { enabled: boolean; presets: number[] }

export const DEFAULT_TIP_PRESETS = [10, 15, 20];

export function cleanTippingSettings(raw: any): TippingSettings {
  if (!raw || typeof raw !== 'object' || typeof raw.enabled !== 'boolean') throw new BadRequestException('tipping needs "enabled" (true or false)');
  const list = raw.presets ?? DEFAULT_TIP_PRESETS;
  if (!Array.isArray(list) || list.length > 3 || !list.every((p) => typeof p === 'number' && p > 0 && p <= 100)) {
    throw new BadRequestException('Tip options must be up to 3 percentages between 1 and 100');
  }
  return { enabled: raw.enabled, presets: [...new Set(list.map((p: number) => round(p)))] };
}

/** The tip for a cart: a percentage of the item subtotal, or the buyer's own amount (never more than the subtotal). */
export function computeTip(subtotal: number, input: { percent?: unknown; amount?: unknown }): { tipAmount: number; tipPercent: number | null } {
  if (input.percent !== undefined && input.percent !== null) {
    const p = input.percent;
    if (typeof p !== 'number' || !(p > 0) || p > 100) throw new BadRequestException('Tip percentage must be between 0 and 100');
    return { tipAmount: round((subtotal * p) / 100), tipPercent: p };
  }
  const a = input.amount ?? 0;
  if (typeof a !== 'number' || !Number.isFinite(a) || a < 0) throw new BadRequestException('Tip must be a positive amount');
  if (a > round(subtotal)) throw new BadRequestException('A tip cannot be more than the items total');
  return { tipAmount: round(a), tipPercent: null };
}
