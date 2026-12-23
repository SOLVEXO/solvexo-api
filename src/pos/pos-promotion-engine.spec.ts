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
