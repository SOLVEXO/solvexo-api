/* eslint-disable prettier/prettier */
/**
 * L1: structured "price difference" record for a sale the till priced locally (local-first sync or an offline replay).
 *
 * The till charged `soldMinor` per unit; the server's own price for the same line is `serverMinor`. Every line that differs is
 * stored (never a rejection — the customer has already paid). The record is *alertable* only when a sold price could not be
 * verified against a price the device legitimately had (current price or one superseded inside the window — `priceVerified`)
 * AND the shortfall/excess is above the store's threshold: `max(percent × server subtotal, fixed amount)`.
 */
export interface PriceDifferenceLine {
  variantId: string;
  sku: string | null;
  qty: number;
  soldMinor: number;
  serverMinor: number;
  /** the sold price equals a price the variant had in the bounded window */
  verified: boolean;
}

export interface PriceDifferenceRecord {
  lines: PriceDifferenceLine[];
  /** Σ (sold − server) × qty over the differing lines; negative = the customer was charged LESS than the server price */
  differenceMinor: number;
  serverSubtotalMinor: number;
  deviceTotalMinor: number | null;
  serverTotalMinor: number;
  thresholdMinor: number;
  /** true when at least one differing line is unverified */
  hasUnverified: boolean;
  /** unverified AND |difference| above the threshold → owner alert */
  alert: boolean;
  recordedAt: Date;
}

export interface PriceDifferenceSettings { percent: number; fixedMinor: number }
export const PRICE_DIFFERENCE_DEFAULTS: PriceDifferenceSettings = { percent: 5, fixedMinor: 0 };

export function resolvePriceDifferenceSettings(raw: any): PriceDifferenceSettings {
  const p = Number(raw?.percent);
  const f = Number(raw?.fixedMinor);
  return {
    percent: Number.isFinite(p) && p >= 0 && p <= 100 ? p : PRICE_DIFFERENCE_DEFAULTS.percent,
    fixedMinor: Number.isFinite(f) && f >= 0 ? Math.round(f) : PRICE_DIFFERENCE_DEFAULTS.fixedMinor,
  };
}

/** "5% or a fixed amount, whichever is larger" */
export function thresholdMinor(serverSubtotalMinor: number, s: PriceDifferenceSettings): number {
  return Math.max(Math.round((Math.max(serverSubtotalMinor, 0) * s.percent) / 100), s.fixedMinor);
}

export interface DiffInputLine { variantId: string; sku?: string | null; qty: number; soldMinor: number; serverMinor: number; verified: boolean }

/** Null when nothing differs (no line, and the device total — when sent — equals the server total). */
export function buildPriceDifference(
  lines: DiffInputLine[],
  o: { soldSubtotalMinor: number; serverTotalMinor: number; deviceTotalMinor: number | null; settings: PriceDifferenceSettings; now?: Date },
): PriceDifferenceRecord | null {
  const differing = lines.filter((l) => l.soldMinor !== l.serverMinor);
  const totalDiffers = o.deviceTotalMinor !== null && Math.abs(o.deviceTotalMinor - o.serverTotalMinor) > 1;
  if (!differing.length && !totalDiffers) return null;
  const differenceMinor = differing.reduce((n, l) => n + (l.soldMinor - l.serverMinor) * l.qty, 0);
  const serverSubtotalMinor = o.soldSubtotalMinor - differenceMinor; // what the same cart would have cost at the server's prices
  const th = thresholdMinor(serverSubtotalMinor, o.settings);
  const hasUnverified = differing.some((l) => !l.verified);
  return {
    lines: differing.map((l) => ({ variantId: String(l.variantId), sku: l.sku ?? null, qty: l.qty, soldMinor: l.soldMinor, serverMinor: l.serverMinor, verified: l.verified })),
    differenceMinor,
    serverSubtotalMinor,
    deviceTotalMinor: o.deviceTotalMinor,
    serverTotalMinor: o.serverTotalMinor,
    thresholdMinor: th,
    hasUnverified,
    alert: hasUnverified && Math.abs(differenceMinor) > th,
    recordedAt: o.now ?? new Date(),
  };
}
