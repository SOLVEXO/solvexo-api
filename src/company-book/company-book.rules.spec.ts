/* eslint-disable prettier/prettier */
import {
  BOOK_ACCOUNTS, accountForMethod, assetDisposalEntry, depreciationSchedule, expenseEntry, feeBillEntry, invoiceEntries, openingEntry,
  partnerPayoutEntry, payrollApprovalEntry, payrollPaymentEntry, refundEntry, transferEntry,
} from './company-book.rules';

const bal = (lines: { accountKey: string; debitMinor: number; creditMinor: number }[], key: string) =>
  lines.filter((l) => l.accountKey === key).reduce((t, l) => t + l.debitMinor - l.creditMinor, 0);

describe('company book rules', () => {
  it('has a unique key and code for every account', () => {
    expect(new Set(BOOK_ACCOUNTS.map((a) => a.key)).size).toBe(BOOK_ACCOUNTS.length);
    expect(new Set(BOOK_ACCOUNTS.map((a) => a.code)).size).toBe(BOOK_ACCOUNTS.length);
  });

  it('bills a paid plan invoice to the subscriber, then records the payment, in PKR', () => {
    const [billed, paid] = invoiceEntries({ _id: 'i1', storeId: 'S1', invoiceNumber: 'INV-1', amountUSD: 11.8, taxAmountUSD: 1.8, paidAt: '2026-11-03T10:00:00Z' }, 280, 'Glow');
    expect(bal(billed.lines, 'receivables')).toBe(330_400);
    expect(bal(billed.lines, 'subscription_revenue')).toBe(-280_000);
    expect(bal(billed.lines, 'sales_tax_payable')).toBe(-50_400);
    expect(billed.lines.find((l) => l.accountKey === 'receivables')).toMatchObject({ partyId: 'S1' });
    expect(bal(paid.lines, 'gateway_clearing')).toBe(330_400);
    expect(bal(paid.lines, 'receivables')).toBe(-330_400);
    const [, manual] = invoiceEntries({ _id: 'i2', storeId: 'S1', amountUSD: 10, paidAt: '2026-11-03', paymentMethodType: 'bank_transfer' }, 280, 'Glow');
    expect(bal(manual.lines, 'bank')).toBe(280_000);
  });

  it('books only the refund growth since what is already posted', () => {
    const inv = { _id: 'i1', storeId: 'S1', amountUSD: 10, refundedAmountUSD: 4, paidAt: '2026-11-03' };
    expect(refundEntry(inv, 280, 0, 'Glow', new Date())?.lines.find((l) => l.accountKey === 'refunds')?.debitMinor).toBe(112_000);
    expect(refundEntry(inv, 280, 56_000, 'Glow', new Date())?.lines.find((l) => l.accountKey === 'refunds')?.debitMinor).toBe(56_000);
    expect(refundEntry(inv, 280, 112_000, 'Glow', new Date())).toBeNull();
  });

  it('books fee bills net, with Solvexo tax on top', () => {
    const e = feeBillEntry({ _id: 'b1', storeId: 'S1', amountUSD: 5, taxAmountUSD: 0.5, paidAt: '2026-11-01', collectionMode: 'manual' }, 280, 'Glow');
    expect(bal(e.lines, 'bank')).toBe(154_000);
    expect(bal(e.lines, 'fee_revenue')).toBe(-140_000);
    expect(bal(e.lines, 'sales_tax_payable')).toBe(-14_000);
  });

  it('expenses a partner payout gross, pays the net, owes the withholding tax', () => {
    const e = partnerPayoutEntry({ _id: 'p1', amountPKR: 10_000, whtPKR: 1_000, netPKR: 9_000, method: 'jazzcash', paidAt: '2026-11-05' }, 'Ali');
    expect(bal(e.lines, 'partner_commission')).toBe(1_000_000);
    expect(bal(e.lines, 'wallet')).toBe(-900_000);
    expect(bal(e.lines, 'wht_payable')).toBe(-100_000);
    expect(accountForMethod('cash')).toBe('cash');
    expect(accountForMethod(null)).toBe('bank');
  });

  it('books an approved payroll by cost type and what is owed, then the payment', () => {
    const line = {
      _id: 'l1', adminId: 'A1', snapshot: { name: 'Rizwan' },
      earnings: [{ category: 'basic', amountPKR: 50_000 }, { category: 'allowance', amountPKR: 8_000 }, { category: 'commission', amountPKR: 3_600 }, { category: 'claim', amountPKR: 1_200 }],
      leaveDeductions: [{ amountPKR: 2_000 }], adjustments: [{ kind: 'bonus', amountPKR: 5_000 }, { kind: 'deduction', amountPKR: 500 }],
      recoveries: [{ amountPKR: 5_000 }], taxPKR: 700, eobiEmployeePKR: 370, eobiEmployerPKR: 1_850,
    };
    const e = payrollApprovalEntry({ _id: 'r1', month: '2026-11', approvedAt: '2026-11-30' }, [line]);
    expect(bal(e.lines, 'salaries')).toBe(4_800_000);
    expect(bal(e.lines, 'allowances')).toBe(800_000);
    expect(bal(e.lines, 'staff_commission')).toBe(360_000);
    expect(bal(e.lines, 'staff_claims')).toBe(120_000);
    expect(bal(e.lines, 'staff_bonus')).toBe(500_000);
    expect(bal(e.lines, 'eobi_expense')).toBe(185_000);
    expect(bal(e.lines, 'eobi_payable')).toBe(-222_000);
    expect(bal(e.lines, 'salary_tax_payable')).toBe(-70_000);
    expect(bal(e.lines, 'employee_advances')).toBe(-500_000);
    expect(bal(e.lines, 'other_income')).toBe(-50_000);
    // Net: 62,800 earned + 5,000 bonus − 2,000 leave − 500 fine − 700 tax − 370 EOBI − 5,000 instalment = 59,230.
    expect(bal(e.lines, 'salaries_payable')).toBe(-5_923_000);
    const paid = payrollPaymentEntry({ ...line, netPKR: 59_230, month: '2026-11', paidOn: '2026-11-30', paidMethod: 'cash' } as any);
    expect(bal(paid.lines, 'salaries_payable')).toBe(5_923_000);
    expect(bal(paid.lines, 'cash')).toBe(-5_923_000);
  });

  it('puts deductions over pay back on the person’s advances instead of a negative payable', () => {
    const e = payrollApprovalEntry({ _id: 'r1', month: '2026-11', approvedAt: '2026-11-30' }, [{
      _id: 'l1', adminId: 'A1', earnings: [{ category: 'basic', amountPKR: 1_000 }], adjustments: [{ kind: 'deduction', amountPKR: 3_000 }],
      taxPKR: 0, eobiEmployeePKR: 0, eobiEmployerPKR: 0,
    }]);
    expect(bal(e.lines, 'employee_advances')).toBe(200_000);
    expect(e.lines.some((l) => l.accountKey === 'salaries_payable')).toBe(false);
  });

  it('records expenses, transfers with charges and opening balances', () => {
    expect(bal(expenseEntry({ _id: 'x', date: '2026-11-02', accountKey: 'rent', amountPKR: 60_000, paidFrom: 'bank' }).lines, 'rent')).toBe(6_000_000);
    const t = transferEntry({ _id: 't', date: '2026-11-10', from: 'gateway_clearing', to: 'bank', amountPKR: 100_000, feePKR: 2_900 });
    expect(bal(t.lines, 'bank')).toBe(9_710_000);
    expect(bal(t.lines, 'gateway_fees')).toBe(290_000);
    const o = openingEntry('opening', new Date(), [{ accountKey: 'bank', debitPKR: 500_000, creditPKR: 0 }, { accountKey: 'loans_payable', debitPKR: 0, creditPKR: 200_000 }]);
    expect(bal(o.lines, 'retained_earnings')).toBe(-30_000_000);
  });

  it('depreciates straight-line to the exact total, and books a disposal gain or loss', () => {
    const asset = { _id: 'a', name: 'Laptop', purchaseDate: '2026-07-15', costPKR: 100_000, salvagePKR: 10_000, usefulLifeMonths: 7, paidFrom: 'bank' };
    const sched = depreciationSchedule(asset);
    expect(sched).toHaveLength(7);
    expect(sched[0]).toEqual({ month: '2026-07', amount: 1_285_714 });
    expect(sched[6].month).toBe('2027-01');
    expect(sched.reduce((t, x) => t + x.amount, 0)).toBe(9_000_000);
    const d = assetDisposalEntry({ ...asset, disposedOn: '2026-12-01', disposalProceedsPKR: 70_000 }, 6_428_570, 'bank');
    expect(bal(d.lines, 'fixed_assets')).toBe(-10_000_000);
    expect(bal(d.lines, 'other_income')).toBe(-(7_000_000 - (10_000_000 - 6_428_570)));
  });
});
