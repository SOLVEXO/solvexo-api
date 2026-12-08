/* eslint-disable prettier/prettier */
import { checkReceipt, normTxn, paymentReference, ReceiptExpectation, ReceiptReading } from './receipt-check.util';

const now = new Date('2026-12-04T10:00:00Z');
const expect0: ReceiptExpectation = { amountPKR: 4999, reference: 'SVX-4821', accountTitle: 'SOLVEXO', accountLast4: '5283', createdAt: new Date('2026-12-04T09:00:00Z'), now };
const good: ReceiptReading = { amountPKR: 4999, transactionId: 'FT2612040001', paidAt: '2026-12-04T09:30:00Z', toAccountHint: 'SOLVEXO ****5283', reference: 'SVX-4821' };
const codes = (r: ReturnType<typeof checkReceipt>, blocking = true) => r.problems.filter((p) => p.blocking === blocking).map((p) => p.code);

describe('bank transfer receipt check', () => {
  it('passes a receipt that matches the amount, account, date and reference', () => {
    expect(checkReceipt(good, expect0, { duplicate: false, readByAi: true })).toEqual({ ok: true, problems: [] });
  });

  it('blocks a short payment, a reused transaction, another receiver and an old transfer', () => {
    expect(codes(checkReceipt({ ...good, amountPKR: 4000 }, expect0, { duplicate: false, readByAi: true }))).toEqual(['amount']);
    expect(codes(checkReceipt(good, expect0, { duplicate: true, readByAi: true }))).toEqual(['duplicate']);
    expect(codes(checkReceipt({ ...good, toAccountHint: 'Ali Traders 9911' }, expect0, { duplicate: false, readByAi: true }))).toEqual(['account']);
    expect(codes(checkReceipt({ ...good, paidAt: '2026-11-20' }, expect0, { duplicate: false, readByAi: true }))).toEqual(['date']);
    expect(codes(checkReceipt({ ...good, paidAt: '2026-12-09' }, expect0, { duplicate: false, readByAi: true }))).toEqual(['date']);
    expect(codes(checkReceipt({ ...good, transactionId: '12' }, expect0, { duplicate: false, readByAi: true }))).toEqual(['transaction-id']);
  });

  it('only flags (does not block) overpayment, a missing reference and an unreadable receiver', () => {
    const r = checkReceipt({ ...good, amountPKR: 5000, reference: null, toAccountHint: null }, expect0, { duplicate: false, readByAi: true });
    expect(r.ok).toBe(true);
    expect(codes(r, false).sort()).toEqual(['account', 'amount', 'reference']);
  });

  it('an unreadable date blocks only when the AI read the receipt', () => {
    expect(checkReceipt({ ...good, paidAt: null }, expect0, { duplicate: false, readByAi: true }).ok).toBe(false);
    expect(checkReceipt({ ...good, paidAt: null }, expect0, { duplicate: false, readByAi: false }).ok).toBe(true);
  });

  it('normalises transaction ids and makes SVX references', () => {
    expect(normTxn(' ft-2612 0400 01 ')).toBe('FT2612040001');
    expect(paymentReference(() => 0)).toBe('SVX-1000');
    expect(paymentReference(() => 0.9999)).toMatch(/^SVX-\d{4}$/);
  });
});
