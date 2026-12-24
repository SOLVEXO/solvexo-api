/* eslint-disable prettier/prettier */
import * as fs from 'fs';
import * as path from 'path';
import { applyPromotions } from './pos-promotion-engine.util';

// The SAME cases the till's Dart engine runs (pos/test/fixtures/promotions_cases.json) — if they ever disagree one of the two suites fails.
const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'promotions_cases.json'), 'utf8')).cases as any[];

describe('L5 server promotion engine == till engine', () => {
  for (const c of cases) {
    it(c.name, () => {
      const r = applyPromotions({ lines: c.lines, promotions: c.promotions, now: new Date(c.at.date + 'Z'), tz: { dow: c.at.dow, minutes: c.at.minutes }, exp: 2 });
      expect(r.totalMinor).toBe(c.expectTotal);
      for (const [id, v] of Object.entries(c.expectPerLine ?? {})) expect(r.applied.reduce((s, a) => s + (a.perLine[id] ?? 0), 0)).toBe(v);
      if (c.expectBlocksCoupon !== undefined) expect(r.blocksCoupon).toBe(c.expectBlocksCoupon);
    });
  }
});

import { promotionsBelowCost } from './pos-promotion-engine.util';

describe('FIX-6 promotions below cost', () => {
  const line = (over: any = {}) => ({ variantId: 'v1', sku: 'S1', name: 'Tea', unitMinor: 1000, qty: 2, unitCostMinor: 800, ...over });
  it('lists a line whose promotion takes it under cost, with how far under', () => {
    // gross 2000, cost 1600, promo 500 → net 1500 < 1600
    const r = promotionsBelowCost([line()], [{ perLine: { '0': 500 } }]);
    expect(r!.lines[0]).toMatchObject({ sku: 'S1', grossMinor: 2000, promoMinor: 500, costMinor: 1600, belowByMinor: 100 });
    expect(r!.totalBelowByMinor).toBe(100);
  });
  it('a promotion that leaves the line at or above cost is fine', () => {
    expect(promotionsBelowCost([line()], [{ perLine: { '0': 400 } }])).toBeNull();
  });
  it('an unknown cost can not be judged, and a line without a promotion is never listed', () => {
    expect(promotionsBelowCost([line({ unitCostMinor: null })], [{ perLine: { '0': 1900 } }])).toBeNull();
    expect(promotionsBelowCost([line({ unitCostMinor: 5000 })], [{ perLine: {} }])).toBeNull();
  });
  it('several promotions on one line add up; each line is judged on its own', () => {
    const r = promotionsBelowCost([line(), line({ sku: 'S2', unitCostMinor: 100 })], [{ perLine: { '0': 300 } }, { perLine: { '0': 300, '1': 100 } }]);
    expect(r!.lines.map((l) => l.sku)).toEqual(['S1']);
    expect(r!.lines[0].promoMinor).toBe(600);
  });
  it('weighed lines (fractional kg) are judged on the exact quantity', () => {
    const r = promotionsBelowCost([line({ qty: 0.5, unitMinor: 2000, unitCostMinor: 1500 })], [{ perLine: { '0': 300 } }]); // gross 1000, cost 750, net 700
    expect(r!.lines[0].belowByMinor).toBe(50);
  });
});
