/* eslint-disable prettier/prettier */
/**
 * Monthly payroll run: tax, EOBI, adjustments, advance recovery and the payslip totals. Free of the database.
 *
 * Salary tax is the annual tax on this month's taxable pay projected over twelve months, divided by twelve —
 * the usual way a monthly payroll withholds it. The slabs are a table finance keeps up to date when the budget
 * changes (payroll will not go for approval until finance has confirmed them).
 */
import { roundPKR, type DeductionLine, type EarningLine } from './payroll.util';

/** One band of a progressive scale: income above `fromPKR` (to the next band) is taxed at `ratePct`. */
export interface TaxBand { fromPKR: number; ratePct: number }

/**
 * Salaried scale of the Finance Act 2025 (tax year 2026, July 2025 – June 2026), as a starting point:
 * 0 up to 600,000; 1% to 1.2m; 11% to 2.2m; 23% to 3.2m; 30% to 4.1m; 35% above.
 * Finance must check it against the current Finance Act before the first run.
 */
export const DEFAULT_TAX_BANDS: TaxBand[] = [
  { fromPKR: 0, ratePct: 0 },
  { fromPKR: 600_000, ratePct: 1 },
  { fromPKR: 1_200_000, ratePct: 11 },
  { fromPKR: 2_200_000, ratePct: 23 },
  { fromPKR: 3_200_000, ratePct: 30 },
  { fromPKR: 4_100_000, ratePct: 35 },
];
/** EOBI: 1% of the minimum wage from the employee, 5% from the employer (minimum wage Rs 37,000). */
export const DEFAULT_EOBI = { employeePKR: 370, employerPKR: 1_850 };

export function annualTax(bands: TaxBand[], annualPKR: number): number {
  const sorted = [...bands].sort((a, b) => a.fromPKR - b.fromPKR);
  let tax = 0;
  for (let i = 0; i < sorted.length; i++) {
    const from = sorted[i].fromPKR;
    const to = sorted[i + 1]?.fromPKR ?? Infinity;
    if (annualPKR <= from) break;
    tax += ((Math.min(annualPKR, to) - from) * sorted[i].ratePct) / 100;
  }
  return roundPKR(tax);
}
/** The fixed amount and rate at each band, the way the Finance Act prints them (for the settings screen). */
export function bandTable(bands: TaxBand[]) {
  const sorted = [...bands].sort((a, b) => a.fromPKR - b.fromPKR);
  return sorted.map((b, i) => ({ fromPKR: b.fromPKR, toPKR: sorted[i + 1]?.fromPKR ?? null, fixedPKR: annualTax(sorted, b.fromPKR), ratePct: b.ratePct }));
}

export const ADJUSTMENT_KINDS = ['bonus', 'reimbursement', 'deduction', 'tax'] as const;
export type AdjustmentKind = (typeof ADJUSTMENT_KINDS)[number];
export const ADJUSTMENT_LABELS: Record<AdjustmentKind, string> = {
  bonus: 'Extra bonus (taxable)', reimbursement: 'Reimbursement (not taxed)', deduction: 'Deduction', tax: 'Tax correction',
};
export interface Adjustment { _id?: string; kind: AdjustmentKind; label: string; amountPKR: number; note?: string | null; byAdminId?: string | null }
export interface PlannedRecovery { advanceId: string; label: string; amountPKR: number }

export interface LineInput {
  earnings: EarningLine[];
  /** From the earnings calculation (unpaid leave). */
  leaveDeductions: DeductionLine[];
  adjustments: Adjustment[];
  /** Advance and loan instalments due this month, in the order they should be taken. */
  recoveries: PlannedRecovery[];
  bands: TaxBand[];
  eobi: { employeePKR: number; employerPKR: number } | null;
}
export interface LineTotals {
  grossPKR: number;
  taxablePKR: number;
  taxPKR: number;
  eobiEmployeePKR: number;
  eobiEmployerPKR: number;
  recoveries: PlannedRecovery[];
  deductions: DeductionLine[];
  totalDeductionsPKR: number;
  netPKR: number;
  notes: string[];
}

/** Gross, tax, EOBI, recoveries and net pay for one person's month. Net is never below zero: recoveries give way first. */
export function lineTotals(i: LineInput): LineTotals {
  const notes: string[] = [];
  const sum = (xs: { amountPKR: number }[]) => xs.reduce((s, x) => s + (x.amountPKR || 0), 0);
  const adj = (k: AdjustmentKind) => i.adjustments.filter(a => a.kind === k);
  const earned = sum(i.earnings);
  const claims = sum(i.earnings.filter(e => e.category === 'claim'));
  const grossPKR = earned + sum(adj('bonus')) + sum(adj('reimbursement'));
  const leave = sum(i.leaveDeductions);
  const taxablePKR = Math.max(0, earned - claims + sum(adj('bonus')) - leave);
  const projected = annualTax(i.bands, taxablePKR * 12);
  const taxPKR = Math.max(0, roundPKR(projected / 12) + sum(adj('tax')));
  const eobiEmployeePKR = i.eobi?.employeePKR ?? 0;
  const eobiEmployerPKR = i.eobi?.employerPKR ?? 0;

  const deductions: DeductionLine[] = [...i.leaveDeductions];
  for (const a of adj('deduction')) deductions.push({ code: `adj:${a._id ?? a.label}`, label: a.label, amountPKR: roundPKR(a.amountPKR), detail: a.note?.trim() || 'Deduction' });
  if (taxPKR > 0) deductions.push({ code: 'tax', label: 'Income tax', amountPKR: taxPKR, detail: `On ${rs(taxablePKR)} taxable this month (${rs(taxablePKR * 12)} a year)` });
  if (eobiEmployeePKR > 0) deductions.push({ code: 'eobi', label: 'EOBI (employee share)', amountPKR: eobiEmployeePKR, detail: 'Fixed monthly contribution' });

  let room = grossPKR - sum(deductions);
  if (room < 0) notes.push('Deductions are more than the pay this month. Check the leave, deductions and tax.');
  const recoveries: PlannedRecovery[] = [];
  for (const r of i.recoveries) {
    const take = Math.max(0, Math.min(r.amountPKR, room));
    if (take < r.amountPKR) notes.push(`Only ${rs(take)} of the ${rs(r.amountPKR)} instalment for ${r.label} fits in this month’s pay.`);
    if (take > 0) {
      recoveries.push({ ...r, amountPKR: take });
      deductions.push({ code: `advance:${r.advanceId}`, label: r.label, amountPKR: take, detail: 'Instalment' });
      room -= take;
    }
  }
  const totalDeductionsPKR = sum(deductions);
  return { grossPKR, taxablePKR, taxPKR, eobiEmployeePKR, eobiEmployerPKR, recoveries, deductions, totalDeductionsPKR, netPKR: Math.max(0, grossPKR - totalDeductionsPKR), notes };
}

const rs = (n: number) => `Rs ${roundPKR(n).toLocaleString('en-PK')}`;

/** The instalment due on an advance or loan this month. */
export const instalmentDue = (a: { amountPKR: number; recoveredPKR: number; installmentPKR: number }) =>
  Math.max(0, Math.min(a.installmentPKR, a.amountPKR - a.recoveredPKR));

export const RUN_STATUSES = ['draft', 'pending_approval', 'approved', 'paid'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** Months are 'YYYY-MM'. */
export const nextMonth = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
};

/** CSV cell: quoted, with formula injection neutralised. */
export const csvCell = (v: unknown) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};
