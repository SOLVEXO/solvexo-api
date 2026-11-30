/* eslint-disable prettier/prettier */
import { DEFAULT_TAX_BANDS, annualTax, bandTable, csvCell, instalmentDue, lineTotals, nextMonth, type LineInput } from './payroll-run.util';
import type { EarningLine } from './payroll.util';

const earn = (over: Partial<EarningLine>[]): EarningLine[] => over.map((o, i) => ({ code: `x${i}`, label: 'Line', category: 'basic', amountPKR: 0, detail: '', ...o }));
const base = (over: Partial<LineInput> = {}): LineInput => ({
  earnings: earn([{ category: 'basic', amountPKR: 100_000 }]), leaveDeductions: [], adjustments: [], recoveries: [], bands: DEFAULT_TAX_BANDS, eobi: null, ...over,
});

describe('payroll run rules', () => {
  it('works out the 2025-26 salaried scale', () => {
    expect(annualTax(DEFAULT_TAX_BANDS, 600_000)).toBe(0);
    expect(annualTax(DEFAULT_TAX_BANDS, 1_200_000)).toBe(6_000);
    expect(annualTax(DEFAULT_TAX_BANDS, 2_200_000)).toBe(116_000);
    expect(annualTax(DEFAULT_TAX_BANDS, 3_200_000)).toBe(346_000);
    expect(annualTax(DEFAULT_TAX_BANDS, 4_100_000)).toBe(616_000);
    expect(annualTax(DEFAULT_TAX_BANDS, 5_100_000)).toBe(966_000);
    expect(bandTable(DEFAULT_TAX_BANDS)[3]).toEqual({ fromPKR: 2_200_000, toPKR: 3_200_000, fixedPKR: 116_000, ratePct: 23 });
  });

  it('withholds a twelfth of the projected annual tax, and taxes neither claims nor reimbursements', () => {
    const t = lineTotals(base({
      earnings: earn([{ category: 'basic', amountPKR: 100_000 }, { category: 'claim', amountPKR: 5_000 }]),
      adjustments: [{ kind: 'reimbursement', label: 'Laptop repair', amountPKR: 3_000 }],
    }));
    // 100,000 × 12 = 1.2m → 6,000 a year → 500 a month.
    expect(t.taxablePKR).toBe(100_000);
    expect(t.taxPKR).toBe(500);
    expect(t.grossPKR).toBe(108_000);
    expect(t.netPKR).toBe(107_500);
  });

  it('taxes an extra bonus, lowers tax for unpaid leave and applies a tax correction', () => {
    const bonus = lineTotals(base({ adjustments: [{ kind: 'bonus', label: 'Eid bonus', amountPKR: 50_000 }] }));
    expect(bonus.taxablePKR).toBe(150_000);
    expect(bonus.taxPKR).toBe(Math.round(annualTax(DEFAULT_TAX_BANDS, 1_800_000) / 12));
    const leave = lineTotals(base({ leaveDeductions: [{ code: 'unpaid_leave', label: 'Unpaid leave', amountPKR: 20_000, detail: '' }] }));
    expect(leave.taxablePKR).toBe(80_000);
    expect(leave.taxPKR).toBe(Math.round(annualTax(DEFAULT_TAX_BANDS, 960_000) / 12));
    const fixed = lineTotals(base({ adjustments: [{ kind: 'tax', label: 'Over-deducted last month', amountPKR: -400 }] }));
    expect(fixed.taxPKR).toBe(100);
    const never = lineTotals(base({ adjustments: [{ kind: 'tax', label: 'Refund', amountPKR: -9_999 }] }));
    expect(never.taxPKR).toBe(0);
  });

  it('takes EOBI and deductions, and recoveries only as far as the pay allows', () => {
    const t = lineTotals(base({
      earnings: earn([{ category: 'basic', amountPKR: 40_000 }]),
      eobi: { employeePKR: 370, employerPKR: 1_850 },
      adjustments: [{ kind: 'deduction', label: 'Lost phone', amountPKR: 30_000 }],
      recoveries: [{ advanceId: 'a1', label: 'Advance recovery', amountPKR: 15_000 }],
    }));
    expect(t.taxPKR).toBe(0);
    expect(t.eobiEmployeePKR).toBe(370);
    expect(t.eobiEmployerPKR).toBe(1_850);
    expect(t.recoveries).toEqual([{ advanceId: 'a1', label: 'Advance recovery', amountPKR: 9_630 }]);
    expect(t.netPKR).toBe(0);
    expect(t.notes.join(' ')).toMatch(/Only Rs 9,630 of the Rs 15,000/);
  });

  it('works out instalments, months and safe CSV cells', () => {
    expect(instalmentDue({ amountPKR: 50_000, recoveredPKR: 45_000, installmentPKR: 10_000 })).toBe(5_000);
    expect(instalmentDue({ amountPKR: 50_000, recoveredPKR: 50_000, installmentPKR: 10_000 })).toBe(0);
    expect(nextMonth('2026-12')).toBe('2027-01');
    expect(nextMonth('2026-07')).toBe('2026-08');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell(null)).toBe('""');
  });
});
