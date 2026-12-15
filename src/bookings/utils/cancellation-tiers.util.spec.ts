/* eslint-disable prettier/prettier */
import { cancellationOutcome, normalizeCancellationTiers, tierFor } from './cancellation-tiers.util';

const fails = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e: any) { return String(e?.message ?? e); } };

describe('normalizeCancellationTiers', () => {
  it('nothing sent means no tiers (the older settings keep working)', () => {
    expect(normalizeCancellationTiers(undefined)).toEqual([]);
    expect(normalizeCancellationTiers(null)).toEqual([]);
    expect(normalizeCancellationTiers([])).toEqual([]);
  });

  it('sorts from the closest to the start to the furthest and keeps whole hours', () => {
    const t = normalizeCancellationTiers([{ withinHours: 48, chargePercent: 50 }, { withinHours: 24, chargePercent: 100 }]);
    expect(t).toEqual([{ withinHours: 24, chargePercent: 100 }, { withinHours: 48, chargePercent: 50 }]);
  });

  it('rejects junk with a readable message', () => {
    expect(fails(() => normalizeCancellationTiers('x'))).toBe('Cancellation tiers must be a list.');
    expect(fails(() => normalizeCancellationTiers([{ withinHours: 0, chargePercent: 10 }]))).toBe('Each cancellation tier needs a whole number of hours between 1 and 2160.');
    expect(fails(() => normalizeCancellationTiers([{ withinHours: 2.5, chargePercent: 10 }]))).toBe('Each cancellation tier needs a whole number of hours between 1 and 2160.');
    expect(fails(() => normalizeCancellationTiers([{ withinHours: 24, chargePercent: 101 }]))).toBe('Each cancellation tier needs a charge between 0 and 100 percent.');
    expect(fails(() => normalizeCancellationTiers([{ withinHours: 24, chargePercent: -1 }]))).toBe('Each cancellation tier needs a charge between 0 and 100 percent.');
    expect(fails(() => normalizeCancellationTiers([{ withinHours: 24, chargePercent: 10 }, { withinHours: 24, chargePercent: 20 }]))).toBe('Two cancellation tiers use the same 24 hours.');
  });

  it('allows at most 5 tiers', () => {
    const six = [1, 2, 3, 4, 5, 6].map((h) => ({ withinHours: h * 10, chargePercent: 100 - h }));
    expect(fails(() => normalizeCancellationTiers(six))).toBe('Use at most 5 cancellation tiers.');
  });

  it('a later cancellation can never cost less than an earlier one', () => {
    const msg = fails(() => normalizeCancellationTiers([{ withinHours: 48, chargePercent: 80 }, { withinHours: 24, chargePercent: 50 }]));
    expect(msg).toBe('A later cancellation cannot cost less than an earlier one. Check the percentages.');
  });
});

describe('tierFor', () => {
  const tiers = [{ withinHours: 24, chargePercent: 100 }, { withinHours: 48, chargePercent: 50 }];
  it('is free with plenty of time left', () => {
    expect(tierFor(tiers, 100)).toBe(null);
    expect(tierFor(tiers, 48)).toBe(null); // exactly 48 h left is still free
  });
  it('picks the tightest tier that still applies', () => {
    expect(tierFor(tiers, 47.9)?.chargePercent).toBe(50);
    expect(tierFor(tiers, 24)?.chargePercent).toBe(50);
    expect(tierFor(tiers, 23.9)?.chargePercent).toBe(100);
    expect(tierFor(tiers, 0)?.chargePercent).toBe(100);
    expect(tierFor(tiers, -5)?.chargePercent).toBe(100); // already started
  });
  it('no tiers means free', () => {
    expect(tierFor([], 1)).toBe(null);
    expect(tierFor(undefined, 1)).toBe(null);
  });
});

describe('cancellationOutcome', () => {
  const tiers = [{ withinHours: 24, chargePercent: 100 }, { withinHours: 48, chargePercent: 50 }];

  it('free cancellation gives everything back', () => {
    const o = cancellationOutcome({ tiers, hoursUntil: 100, price: 200, amountPaid: 60 });
    expect(o).toEqual({ tier: null, chargePercent: 0, keep: 0, refundDue: 60, feeDue: 0 });
  });

  it('50 percent tier: advance covers part of the charge, the rest of the advance goes back', () => {
    const o = cancellationOutcome({ tiers, hoursUntil: 30, price: 200, amountPaid: 150 });
    expect(o.keep).toBe(100);
    expect(o.refundDue).toBe(50);
    expect(o.feeDue).toBe(0);
  });

  it('a late cancellation with a small advance leaves a fee to collect', () => {
    const o = cancellationOutcome({ tiers, hoursUntil: 10, price: 200, amountPaid: 60 });
    expect(o.keep).toBe(200);
    expect(o.refundDue).toBe(0);
    expect(o.feeDue).toBe(140);
  });

  it('nothing paid and a free window owes nothing', () => {
    expect(cancellationOutcome({ tiers, hoursUntil: 100, price: 200, amountPaid: 0 })).toEqual({ tier: null, chargePercent: 0, keep: 0, refundDue: 0, feeDue: 0 });
  });

  it('money is rounded to cents and never negative', () => {
    const o = cancellationOutcome({ tiers: [{ withinHours: 24, chargePercent: 33.33 }], hoursUntil: 5, price: 99.99, amountPaid: 0 });
    expect(o.keep).toBe(33.33);
    expect(o.feeDue).toBe(33.33);
    expect(cancellationOutcome({ tiers, hoursUntil: 1, price: 0, amountPaid: 0 }).keep).toBe(0);
  });
});
