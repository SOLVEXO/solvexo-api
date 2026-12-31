/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';

/** Automatic review requests: what the seller chooses (one row per store, inside StoreReviewSettings.auto). */
export interface AutoReviewSettings {
  enabled: boolean;
  /** Days after delivery (physical), payment (digital) or an in-store sale. */
  delayDays: number;
  /** Used while an order is only marked shipped (the seller never marks it delivered). */
  shippedDays: number;
  reminder: boolean;
  reminderDays: number;
  email: boolean;
  whatsapp: boolean;
  sms: boolean;
  /** A review from a verified buyer goes live at once, whatever its rating. */
  autoPublishVerified: boolean;
  /** Nothing that happened before this moment is ever asked about. */
  enabledAt: Date | null;
}

export const DEFAULT_AUTO_REVIEW: AutoReviewSettings = {
  enabled: false, delayDays: 3, shippedDays: 10, reminder: true, reminderDays: 5,
  email: true, whatsapp: true, sms: true, autoPublishVerified: false, enabledAt: null,
};

const RANGES = { delayDays: [1, 30], shippedDays: [3, 45], reminderDays: [2, 30] } as const;
const BOOLS = ['enabled', 'reminder', 'email', 'whatsapp', 'sms', 'autoPublishVerified'] as const;

const inRange = (v: unknown, [min, max]: readonly [number, number]) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/**
 * Saved settings over the defaults. A store that switched the old "Review request" email on before this engine existed
 * keeps being asked (`legacy`), until it saves its own choice here.
 */
export function resolveAutoReview(saved: any, legacy: { enabled?: boolean; delayDays?: number | null } = {}): AutoReviewSettings {
  const s: any = saved ?? {};
  const out: AutoReviewSettings = { ...DEFAULT_AUTO_REVIEW };
  for (const k of BOOLS) if (typeof s[k] === 'boolean') (out as any)[k] = s[k];
  if (typeof s.enabled !== 'boolean') out.enabled = legacy.enabled === true;
  for (const k of Object.keys(RANGES) as (keyof typeof RANGES)[]) if (inRange(s[k], RANGES[k])) out[k] = s[k];
  if (!inRange(s.delayDays, RANGES.delayDays) && inRange(legacy.delayDays, RANGES.delayDays)) out.delayDays = legacy.delayDays as number;
  out.enabledAt = s.enabledAt ? new Date(s.enabledAt) : null;
  return out;
}

/** Only the keys that were sent, checked. */
export function validateAutoReviewPatch(body: any): Partial<AutoReviewSettings> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('Nothing to save');
  const out: any = {};
  for (const k of BOOLS) {
    if (body[k] === undefined) continue;
    if (typeof body[k] !== 'boolean') throw new BadRequestException(`${k} must be true or false`);
    out[k] = body[k];
  }
  const labels = { delayDays: 'Days before asking', shippedDays: 'Days after shipping', reminderDays: 'Days before the reminder' };
  for (const k of Object.keys(RANGES) as (keyof typeof RANGES)[]) {
    if (body[k] === undefined) continue;
    if (!inRange(body[k], RANGES[k])) throw new BadRequestException(`${labels[k]}: choose ${RANGES[k][0]} to ${RANGES[k][1]} days`);
    out[k] = body[k];
  }
  return out;
}
