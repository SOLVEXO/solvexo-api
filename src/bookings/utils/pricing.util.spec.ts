/* eslint-disable prettier/prettier */
import { applyPriceRules, normalizePriceRules, ruleMatches, type PriceRule } from './pricing.util';

const rule = (over: Partial<PriceRule> & { when: PriceRule['when'] }): PriceRule => ({ id: 'r', label: 'Rule', kind: 'surcharge', percent: 20, ...over });
const ctx = (day: string, startTime = '10:00', hoursUntilStart = 100) => ({ day, startTime, hoursUntilStart });
// 2026-12-12 is a Saturday, 2026-12-14 a Monday
describe('applyPriceRules', () => {
  it('no rules: the subtotal is the total', () => {
    expect(applyPriceRules(100, [], ctx('2026-12-14'))).toEqual({ subtotal: 100, adjustments: [], total: 100 });
  });
  it('a weekend surcharge applies on Saturday, not on Monday', () => {
    const r = [rule({ label: 'Weekend', when: { weekdays: [0, 6] } })];
    expect(applyPriceRules(100, r, ctx('2026-12-12')).total).toBe(120);
    expect(applyPriceRules(100, r, ctx('2026-12-14')).total).toBe(100);
  });
  it('percentages add up, flat amounts are added once', () => {
    const r = [rule({ id: 'a', when: { weekdays: [6] } }), rule({ id: 'b', percent: 10, when: { from: '2026-12-01', to: '2026-12-31' } }), rule({ id: 'c', percent: undefined, amount: 15, when: { weekdays: [6] } })];
    const q = applyPriceRules(100, r, ctx('2026-12-12'));
    expect(q.adjustments.map((x) => x.amount)).toEqual([20, 10, 15]);
    expect(q.total).toBe(145);
  });
  it('a discount lowers the price and never below zero', () => {
    expect(applyPriceRules(100, [rule({ kind: 'discount', percent: 25, when: { weekdays: [1] } })], ctx('2026-12-14')).total).toBe(75);
    expect(applyPriceRules(10, [rule({ kind: 'discount', percent: undefined, amount: 50, when: { weekdays: [1] } })], ctx('2026-12-14')).total).toBe(0);
  });
  it('every condition of a rule must hold (weekend AND evening)', () => {
    const r = [rule({ when: { weekdays: [6], timeFrom: '18:00', timeTo: '23:00' } })];
    expect(applyPriceRules(100, r, ctx('2026-12-12', '19:00')).total).toBe(120);
    expect(applyPriceRules(100, r, ctx('2026-12-12', '10:00')).total).toBe(100);
    expect(applyPriceRules(100, r, ctx('2026-12-14', '19:00')).total).toBe(100);
  });
  it('a time window can cross midnight', () => {
    const r = rule({ when: { timeFrom: '22:00', timeTo: '02:00' } });
    expect(ruleMatches(r, ctx('2026-12-14', '23:30'))).toBe(true);
    expect(ruleMatches(r, ctx('2026-12-14', '01:00'))).toBe(true);
    expect(ruleMatches(r, ctx('2026-12-14', '12:00'))).toBe(false);
  });
  it('the end time itself is outside the window', () => {
    expect(ruleMatches(rule({ when: { timeFrom: '18:00', timeTo: '20:00' } }), ctx('2026-12-14', '20:00'))).toBe(false);
  });
  it('a date window is inclusive, and a yearly season crosses New Year', () => {
    const once = rule({ when: { from: '2026-12-20', to: '2026-12-25' } });
    expect(ruleMatches(once, ctx('2026-12-20'))).toBe(true);
    expect(ruleMatches(once, ctx('2026-12-25'))).toBe(true);
    expect(ruleMatches(once, ctx('2026-12-26'))).toBe(false);
    const yearly = rule({ when: { from: '2000-12-15', to: '2000-01-05', yearly: true } });
    expect(ruleMatches(yearly, ctx('2031-12-31'))).toBe(true);
    expect(ruleMatches(yearly, ctx('2032-01-03'))).toBe(true);
    expect(ruleMatches(yearly, ctx('2032-03-01'))).toBe(false);
  });
  it('last-minute: only when fewer hours are left than the window', () => {
    const r = [rule({ percent: 50, when: { withinHours: 24 } })];
    expect(applyPriceRules(100, r, ctx('2026-12-14', '10:00', 5)).total).toBe(150);
    expect(applyPriceRules(100, r, ctx('2026-12-14', '10:00', 24)).total).toBe(100);
    expect(applyPriceRules(100, r, ctx('2026-12-14', '10:00', -1)).total).toBe(100);
  });
  it('rounds to cents', () => {
    expect(applyPriceRules(33.33, [rule({ percent: 10, when: { weekdays: [1] } })], ctx('2026-12-14')).total).toBe(36.66);
  });
});

describe('normalizePriceRules', () => {
  const ok = { label: 'Weekend', kind: 'surcharge', percent: 20, when: { weekdays: [6, 0] } };
  it('accepts a good rule and gives it an id', () => {
    const [r] = normalizePriceRules([ok]);
    expect(r.id.length > 0).toBe(true);
    expect(r.when.weekdays).toEqual([0, 6]);
    expect(r.percent).toBe(20);
  });
  it('needs a name, a percentage or amount, and a condition', () => {
    expect(() => normalizePriceRules([{ ...ok, label: ' ' }])).toThrow();
    expect(() => normalizePriceRules([{ ...ok, percent: 0 }])).toThrow();
    expect(() => normalizePriceRules([{ label: 'x', percent: 5, when: {} }])).toThrow();
  });
  it('refuses a discount over 100 percent, bad dates, bad times and too many rules', () => {
    expect(() => normalizePriceRules([{ ...ok, kind: 'discount', percent: 120 }])).toThrow();
    expect(() => normalizePriceRules([{ ...ok, when: { from: '2026-13-40' } }])).toThrow();
    expect(() => normalizePriceRules([{ ...ok, when: { from: '2026-12-30', to: '2026-12-01' } }])).toThrow();
    expect(() => normalizePriceRules([{ ...ok, when: { timeFrom: '25:00' } }])).toThrow();
    expect(() => normalizePriceRules(Array.from({ length: 11 }, () => ok))).toThrow();
  });
  it('seven days selected means every day (no weekday condition)', () => {
    expect(() => normalizePriceRules([{ ...ok, when: { weekdays: [0, 1, 2, 3, 4, 5, 6] } }])).toThrow(); // then it has no condition left
    const [r] = normalizePriceRules([{ ...ok, when: { weekdays: [0, 1, 2, 3, 4, 5, 6], withinHours: 12 } }]);
    expect(r.when.weekdays).toBe(undefined);
  });
});
