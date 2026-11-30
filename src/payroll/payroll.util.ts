/* eslint-disable prettier/prettier */
/**
 * Payroll rules, kept free of the database so they can be tested on their own.
 *
 * Money is whole rupees (PKR). Months are 'YYYY-MM' and days 'YYYY-MM-DD', both in Pakistan time.
 * Phase 1 works out what someone has earned so far in a month (earnings preview); the monthly run, tax and
 * EOBI come in phase 2 and build on `computeEarnings`.
 */

export const RULE_TYPES = ['visit', 'onboarding', 'retainer', 'manual'] as const;
export type RuleType = (typeof RULE_TYPES)[number];
/** Where a rule's money lands (and later, which expense account it posts to). */
export const RULE_CATEGORIES = ['travel', 'commission', 'incentive'] as const;
export type RuleCategory = (typeof RULE_CATEGORIES)[number];
export type LineCategory = 'basic' | 'allowance' | RuleCategory | 'bonus' | 'claim';

export const EMPLOYMENT_TYPES = ['permanent', 'probation', 'contract', 'part_time', 'intern'] as const;
export const PAY_METHODS = ['bank', 'jazzcash', 'easypaisa', 'cash'] as const;
export const CLAIM_CATEGORIES = ['petrol', 'travel', 'meals', 'mobile', 'other'] as const;
export type ClaimCategory = (typeof CLAIM_CATEGORIES)[number];
export const CLAIM_LABELS: Record<ClaimCategory, string> = {
  petrol: 'Petrol', travel: 'Travel', meals: 'Meals', mobile: 'Mobile', other: 'Other expense',
};

export interface IncentiveRule {
  key: string;
  type: RuleType;
  label: string;
  category: RuleCategory;
  /** visit: per visit · onboarding: per store's first payment · retainer: per paying store a month · manual: per unit. */
  ratePKR: number;
  /** onboarding only: % of the store's first payment, on top of ratePKR. */
  percent?: number | null;
  /** Most this rule pays in a month (null = no limit). */
  capPKR?: number | null;
  /** manual only: what is counted, e.g. "listings", "shipments", "tickets". */
  unitLabel?: string | null;
}
export interface PerfTier {
  /** Achievement % from which this tier applies. */
  fromPct: number;
  /** % of the person's bonus paid in this tier. */
  payoutPct: number;
}
export interface PerfConfig {
  enabled: boolean;
  /** targets: Sales Ops monthly targets · score: a 1–5 manager score. */
  basis: 'targets' | 'score';
  tiers: PerfTier[];
  /** % of the bonus paid for a score of 1, 2, 3, 4 and 5. */
  scorePayout: number[];
}
export const DEFAULT_TIERS: PerfTier[] = [
  { fromPct: 80, payoutPct: 50 },
  { fromPct: 100, payoutPct: 100 },
  { fromPct: 120, payoutPct: 150 },
];
export const DEFAULT_SCORE_PAYOUT = [0, 25, 50, 100, 150];
export const defaultPerf = (): PerfConfig => ({ enabled: false, basis: 'targets', tiers: DEFAULT_TIERS.map(t => ({ ...t })), scorePayout: [...DEFAULT_SCORE_PAYOUT] });

export interface LeaveType {
  key: string;
  label: string;
  /** Days a leave year; null = no limit (unpaid leave). */
  daysPerYear: number | null;
  paid: boolean;
}
export const DEFAULT_LEAVE_TYPES: LeaveType[] = [
  { key: 'casual', label: 'Casual leave', daysPerYear: 10, paid: true },
  { key: 'sick', label: 'Sick leave', daysPerYear: 8, paid: true },
  { key: 'annual', label: 'Annual leave', daysPerYear: 14, paid: true },
  { key: 'unpaid', label: 'Unpaid leave', daysPerYear: null, paid: false },
];

export const roundPKR = (n: number) => Math.round(Number(n) || 0);
export const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

/** Pakistan time (UTC+5, no daylight saving). */
const PKT = 5 * 3_600_000;
export const pktDay = (d: Date | string | number) => new Date(new Date(d).getTime() + PKT).toISOString().slice(0, 10);
export const daysInMonth = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
const dayNum = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000;
const fromNum = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);
export const monthOfDay = (day: string) => day.slice(0, 7);
export const firstDay = (month: string) => `${month}-01`;
export const lastDay = (month: string) => `${month}-${String(daysInMonth(month)).padStart(2, '0')}`;

/** Days of the month someone was employed (join / exit dates included). */
export function payableDays(month: string, joinDate?: string | null, exitDate?: string | null): { payable: number; total: number } {
  const total = daysInMonth(month);
  const start = Math.max(dayNum(firstDay(month)), joinDate && isDay(joinDate) ? dayNum(joinDate) : -Infinity);
  const end = Math.min(dayNum(lastDay(month)), exitDate && isDay(exitDate) ? dayNum(exitDate) : Infinity);
  return { payable: Math.max(0, Math.min(total, end - start + 1)), total };
}

/** Working days from `from` to `to` (both included), skipping the weekly days off (0 = Sunday). A one-day half day is 0.5. */
export function leaveDays(from: string, to: string, weeklyOff: number[] = [0], halfDay = false, within?: { from: string; to: string }): number {
  let a = dayNum(from), b = dayNum(to);
  if (within) { a = Math.max(a, dayNum(within.from)); b = Math.min(b, dayNum(within.to)); }
  let n = 0;
  for (let d = a; d <= b; d++) if (!weeklyOff.includes(new Date(d * 86_400_000).getUTCDay())) n++;
  return halfDay && from === to ? n * 0.5 : n;
}

/** The leave year that contains `day`, e.g. July–June when it starts in month 7. */
export function leaveYear(day: string, startMonth = 7): { from: string; to: string; label: string } {
  const [y, m] = day.split('-').map(Number);
  const startY = m >= startMonth ? y : y - 1;
  const from = `${startY}-${String(startMonth).padStart(2, '0')}-01`;
  const to = fromNum(dayNum(`${startY + 1}-${String(startMonth).padStart(2, '0')}-01`) - 1);
  return { from, to, label: startMonth === 1 ? String(startY) : `${startY}–${String(startY + 1).slice(2)}` };
}

export interface TargetActuals { wonDeals: number; wonValuePKR: number; activities: number; visits: number }
export interface TargetGoals { wonDeals?: number | null; wonValuePKR?: number | null; activities?: number | null; visits?: number | null }
/** Average achievement over the goals that are set, each counted up to 200%. Null when no goal is set. */
export function achievementPct(actual: TargetActuals, goals: TargetGoals | null): number | null {
  if (!goals) return null;
  const parts = (['wonDeals', 'wonValuePKR', 'activities', 'visits'] as const)
    .filter(k => (goals[k] ?? 0) > 0)
    .map(k => Math.min(2, (actual[k] ?? 0) / (goals[k] as number)));
  if (!parts.length) return null;
  return Math.round((parts.reduce((s, p) => s + p, 0) / parts.length) * 100);
}
/** The highest tier reached pays; below the first tier pays nothing. */
export function tierPayout(pct: number, tiers: PerfTier[]): number {
  return [...tiers].sort((a, b) => a.fromPct - b.fromPct).reduce((pay, t) => (pct >= t.fromPct ? t.payoutPct : pay), 0);
}

export interface EarningLine {
  code: string;
  label: string;
  category: LineCategory;
  amountPKR: number;
  detail: string;
}
export interface DeductionLine { code: string; label: string; amountPKR: number; detail: string }
export interface EarningsInput {
  month: string;
  profile: {
    basicSalaryPKR: number;
    allowances: { key: string; label: string; amountPKR: number }[];
    joinDate?: string | null;
    exitDate?: string | null;
    bonusTargetPKR?: number | null;
  };
  rules: IncentiveRule[];
  perf: PerfConfig | null;
  counts: {
    visits: number;
    /** PKR value of each store's first payment that fell in the month. */
    onboardings: number[];
    retainerStores: number;
    /** Approved units by rule key. */
    manual: Record<string, number>;
    achievementPct: number | null;
    score: number | null;
  };
  claims: { id: string; category: ClaimCategory; amountPKR: number; note?: string | null }[];
  unpaidLeaveDays: number;
}
export interface Earnings {
  month: string;
  earnings: EarningLine[];
  deductions: DeductionLine[];
  grossPKR: number;
  deductionsPKR: number;
  netPKR: number;
  payableDays: number;
  totalDays: number;
  notes: string[];
}

const rs = (n: number) => `Rs ${roundPKR(n).toLocaleString('en-PK')}`;
const capped = (amount: number, cap?: number | null) => (cap != null && cap >= 0 ? Math.min(amount, cap) : amount);
const capNote = (raw: number, cap?: number | null) => (cap != null && cap >= 0 && raw > cap ? ` (limit ${rs(cap)})` : '');

/** What someone earns in the month from their pay profile, plan, counted activity, approved claims and unpaid leave. */
export function computeEarnings(input: EarningsInput): Earnings {
  const { month, profile, counts } = input;
  const notes: string[] = [];
  const { payable, total } = payableDays(month, profile.joinDate, profile.exitDate);
  const part = payable / total;
  const prorate = payable < total ? ` · ${payable} of ${total} days` : '';
  const earnings: EarningLine[] = [];

  if ((profile.basicSalaryPKR ?? 0) > 0)
    earnings.push({ code: 'basic', label: 'Basic salary', category: 'basic', amountPKR: roundPKR(profile.basicSalaryPKR * part), detail: `${rs(profile.basicSalaryPKR)} a month${prorate}` });
  for (const a of profile.allowances ?? [])
    if ((a.amountPKR ?? 0) > 0)
      earnings.push({ code: `allowance:${a.key}`, label: a.label, category: 'allowance', amountPKR: roundPKR(a.amountPKR * part), detail: `${rs(a.amountPKR)} a month${prorate}` });

  for (const r of input.rules) {
    let raw = 0, detail = '';
    if (r.type === 'visit') {
      raw = counts.visits * r.ratePKR;
      detail = `${counts.visits} visit${counts.visits === 1 ? '' : 's'} × ${rs(r.ratePKR)}`;
    } else if (r.type === 'onboarding') {
      const pct = r.percent ?? 0;
      raw = counts.onboardings.reduce((s, first) => s + r.ratePKR + (first * pct) / 100, 0);
      const how = [r.ratePKR > 0 ? `${rs(r.ratePKR)} each` : '', pct > 0 ? `${pct}% of first payment` : ''].filter(Boolean).join(' + ');
      detail = `${counts.onboardings.length} store${counts.onboardings.length === 1 ? '' : 's'} paid for the first time${how ? ` · ${how}` : ''}`;
    } else if (r.type === 'retainer') {
      raw = counts.retainerStores * r.ratePKR;
      detail = `${counts.retainerStores} paying store${counts.retainerStores === 1 ? '' : 's'} × ${rs(r.ratePKR)}`;
    } else {
      const units = counts.manual[r.key] ?? 0;
      raw = units * r.ratePKR;
      detail = `${units} ${r.unitLabel || 'units'} × ${rs(r.ratePKR)}`;
    }
    earnings.push({ code: `rule:${r.key}`, label: r.label, category: r.category, amountPKR: roundPKR(capped(raw, r.capPKR)), detail: detail + capNote(raw, r.capPKR) });
  }

  const bonus = profile.bonusTargetPKR ?? 0;
  if (input.perf?.enabled && bonus > 0) {
    let payout = 0, detail: string;
    if (input.perf.basis === 'targets') {
      if (counts.achievementPct == null) { detail = 'No Sales Ops targets set for this month'; notes.push('Set monthly targets in Sales Ops → Team to work out the performance bonus.'); }
      else { payout = tierPayout(counts.achievementPct, input.perf.tiers); detail = `Targets ${counts.achievementPct}% achieved → ${payout}% of ${rs(bonus)}`; }
    } else if (counts.score == null) { detail = 'No score yet for this month'; notes.push('The manager has not scored this month yet.'); }
    else { payout = input.perf.scorePayout[counts.score - 1] ?? 0; detail = `Score ${counts.score} of 5 → ${payout}% of ${rs(bonus)}`; }
    earnings.push({ code: 'bonus:performance', label: 'Performance bonus', category: 'bonus', amountPKR: roundPKR((bonus * payout) / 100), detail });
  }

  for (const c of input.claims)
    earnings.push({ code: `claim:${c.id}`, label: `${CLAIM_LABELS[c.category] ?? 'Expense'} claim`, category: 'claim', amountPKR: roundPKR(c.amountPKR), detail: c.note?.trim() || 'Approved claim' });

  const deductions: DeductionLine[] = [];
  if (input.unpaidLeaveDays > 0) {
    const monthly = (profile.basicSalaryPKR ?? 0) + (profile.allowances ?? []).reduce((s, a) => s + (a.amountPKR ?? 0), 0);
    const perDay = monthly / total;
    const fixedPaid = earnings.filter(e => e.category === 'basic' || e.category === 'allowance').reduce((s, e) => s + e.amountPKR, 0);
    const amount = Math.min(fixedPaid, roundPKR(perDay * input.unpaidLeaveDays));
    if (amount > 0) deductions.push({ code: 'unpaid_leave', label: 'Unpaid leave', amountPKR: amount, detail: `${input.unpaidLeaveDays} day${input.unpaidLeaveDays === 1 ? '' : 's'} × ${rs(perDay)} a day` });
  }

  const grossPKR = earnings.reduce((s, e) => s + e.amountPKR, 0);
  const deductionsPKR = deductions.reduce((s, d) => s + d.amountPKR, 0);
  return { month, earnings, deductions, grossPKR, deductionsPKR, netPKR: grossPKR - deductionsPKR, payableDays: payable, totalDays: total, notes };
}

/** Only the parts of someone's pay a team manager may see: incentives, bonus and claims (no salary or allowances). */
export const MANAGER_CATEGORIES: LineCategory[] = ['travel', 'commission', 'incentive', 'bonus', 'claim'];
export function managerView(e: Earnings): Earnings {
  const earnings = e.earnings.filter(l => MANAGER_CATEGORIES.includes(l.category));
  const grossPKR = earnings.reduce((s, l) => s + l.amountPKR, 0);
  return { ...e, earnings, deductions: [], grossPKR, deductionsPKR: 0, netPKR: grossPKR };
}

/** A rule key from its label: lowercase letters, digits and underscores. */
export const ruleKey = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'rule';
