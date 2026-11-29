/* eslint-disable prettier/prettier */
import {
  achievementPct,
  computeEarnings,
  defaultPerf,
  leaveDays,
  leaveYear,
  managerView,
  payableDays,
  tierPayout,
  type EarningsInput,
} from './payroll.util';

const base = (over: Partial<EarningsInput> = {}): EarningsInput => ({
  month: '2026-11',
  profile: { basicSalaryPKR: 60_000, allowances: [{ key: 'petrol', label: 'Petrol', amountPKR: 8_000 }, { key: 'lunch', label: 'Lunch', amountPKR: 4_000 }], bonusTargetPKR: 10_000 },
  rules: [],
  perf: null,
  counts: { visits: 0, onboardings: [], retainerStores: 0, manual: {}, achievementPct: null, score: null },
  claims: [],
  unpaidLeaveDays: 0,
  ...over,
});
const line = (e: ReturnType<typeof computeEarnings>, code: string) => e.earnings.find((l) => l.code === code);

describe('payroll rules', () => {
  it('pays a fixed-salary person their basic and allowances', () => {
    const e = computeEarnings(base());
    expect(e.grossPKR).toBe(72_000);
    expect(e.netPKR).toBe(72_000);
    expect(line(e, 'basic')?.amountPKR).toBe(60_000);
    expect(line(e, 'allowance:petrol')?.detail).toBe('Rs 8,000 a month');
  });

  it('pays only the days employed in a joining month', () => {
    expect(payableDays('2026-11', '2026-11-16')).toEqual({ payable: 15, total: 30 });
    expect(payableDays('2026-11', null, '2026-11-10')).toEqual({ payable: 10, total: 30 });
    expect(payableDays('2026-11', '2026-12-01')).toEqual({ payable: 0, total: 30 });
    const e = computeEarnings(base({ profile: { ...base().profile, joinDate: '2026-11-16' } }));
    expect(line(e, 'basic')?.amountPKR).toBe(30_000);
    expect(line(e, 'basic')?.detail).toContain('15 of 30 days');
  });

  it('works out each incentive rule, with a monthly limit', () => {
    const e = computeEarnings(base({
      rules: [
        { key: 'visits', type: 'visit', label: 'Visit commission', category: 'commission', ratePKR: 150 },
        { key: 'petrol_visit', type: 'visit', label: 'Petrol per visit', category: 'travel', ratePKR: 100, capPKR: 2_000 },
        { key: 'onboard', type: 'onboarding', label: 'Onboarding', category: 'commission', ratePKR: 2_000, percent: 10 },
        { key: 'retainer', type: 'retainer', label: 'Retainer', category: 'commission', ratePKR: 500 },
        { key: 'listings', type: 'manual', label: 'Product listing', category: 'incentive', ratePKR: 20, unitLabel: 'listings' },
      ],
      counts: { visits: 24, onboardings: [5_000, 10_000], retainerStores: 6, manual: { listings: 120 }, achievementPct: null, score: null },
    }));
    expect(line(e, 'rule:visits')?.amountPKR).toBe(3_600);
    expect(line(e, 'rule:petrol_visit')?.amountPKR).toBe(2_000);
    expect(line(e, 'rule:petrol_visit')?.detail).toContain('limit Rs 2,000');
    expect(line(e, 'rule:onboard')?.amountPKR).toBe(2_000 * 2 + 1_500);
    expect(line(e, 'rule:retainer')?.amountPKR).toBe(3_000);
    expect(line(e, 'rule:listings')?.amountPKR).toBe(2_400);
    expect(line(e, 'rule:listings')?.detail).toBe('120 listings × Rs 20');
  });

  it('pays the performance bonus by target tier or by score', () => {
    const perf = { ...defaultPerf(), enabled: true };
    const at = (pct: number | null) => line(computeEarnings(base({ perf, counts: { ...base().counts, achievementPct: pct } })), 'bonus:performance');
    expect(at(79)?.amountPKR).toBe(0);
    expect(at(85)?.amountPKR).toBe(5_000);
    expect(at(100)?.amountPKR).toBe(10_000);
    expect(at(130)?.amountPKR).toBe(15_000);
    const none = computeEarnings(base({ perf }));
    expect(line(none, 'bonus:performance')?.amountPKR).toBe(0);
    expect(none.notes.join(' ')).toMatch(/targets/i);

    const byScore = computeEarnings(base({ perf: { ...perf, basis: 'score' }, counts: { ...base().counts, score: 4 } }));
    expect(line(byScore, 'bonus:performance')?.amountPKR).toBe(10_000);
    expect(tierPayout(120, [{ fromPct: 120, payoutPct: 150 }, { fromPct: 80, payoutPct: 50 }])).toBe(150);
  });

  it('averages target achievement over the goals that are set, each up to 200%', () => {
    expect(achievementPct({ wonDeals: 3, wonValuePKR: 0, activities: 0, visits: 40 }, { wonDeals: 3, visits: 20 })).toBe(150);
    expect(achievementPct({ wonDeals: 9, wonValuePKR: 0, activities: 0, visits: 0 }, { wonDeals: 3 })).toBe(200);
    expect(achievementPct({ wonDeals: 1, wonValuePKR: 0, activities: 0, visits: 0 }, { wonDeals: null })).toBeNull();
    expect(achievementPct({ wonDeals: 1, wonValuePKR: 0, activities: 0, visits: 0 }, null)).toBeNull();
  });

  it('adds approved claims and deducts unpaid leave per day', () => {
    const e = computeEarnings(base({ claims: [{ id: 'c1', category: 'petrol', amountPKR: 1_250, note: 'Lahore visits' }], unpaidLeaveDays: 2 }));
    expect(line(e, 'claim:c1')).toMatchObject({ category: 'claim', amountPKR: 1_250, label: 'Petrol claim' });
    expect(e.deductions[0]).toMatchObject({ code: 'unpaid_leave', amountPKR: 4_800 });
    expect(e.netPKR).toBe(72_000 + 1_250 - 4_800);
  });

  it('never deducts more than the fixed pay', () => {
    const e = computeEarnings(base({ unpaidLeaveDays: 40 }));
    expect(e.deductionsPKR).toBe(72_000);
  });

  it('shows a manager only incentives, bonus and claims', () => {
    const e = computeEarnings(base({
      rules: [{ key: 'visits', type: 'visit', label: 'Visits', category: 'commission', ratePKR: 100 }],
      counts: { ...base().counts, visits: 5 },
      unpaidLeaveDays: 1,
    }));
    const m = managerView(e);
    expect(m.earnings.map((l) => l.code)).toEqual(['rule:visits']);
    expect(m.deductions).toEqual([]);
    expect(m.netPKR).toBe(500);
  });

  it('counts leave in working days', () => {
    // 2026-11-23 is a Monday; the 29th a Sunday.
    expect(leaveDays('2026-11-23', '2026-11-29')).toBe(6);
    expect(leaveDays('2026-11-23', '2026-11-29', [0, 6])).toBe(5);
    expect(leaveDays('2026-11-24', '2026-11-24', [0], true)).toBe(0.5);
    expect(leaveDays('2026-11-28', '2026-12-03', [0], false, { from: '2026-12-01', to: '2026-12-31' })).toBe(3);
  });

  it('finds the leave year', () => {
    expect(leaveYear('2026-11-29')).toEqual({ from: '2026-07-01', to: '2027-06-30', label: '2026–27' });
    expect(leaveYear('2027-03-01')).toMatchObject({ from: '2026-07-01' });
    expect(leaveYear('2026-03-01', 1)).toEqual({ from: '2026-01-01', to: '2026-12-31', label: '2026' });
  });
});
