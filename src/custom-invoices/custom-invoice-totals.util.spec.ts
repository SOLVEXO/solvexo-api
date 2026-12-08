/* eslint-disable prettier/prettier */
import { addInterval, cleanDiscount, cleanLines, computeTotals, formatMoney, InvoiceInputError } from './custom-invoice-totals.util';

const line = (over: any = {}) => ({ description: 'Store setup', quantity: 1, unitAmount: 100, ...over });

describe('custom invoice totals', () => {
  it('adds lines, takes line discounts off, and charges tax on taxable lines only', () => {
    const lines = cleanLines([line({ quantity: 2, unitAmount: 150 }), line({ unitAmount: 100, discountPercent: 10 }), line({ unitAmount: 50, taxable: false })], 'USD');
    const t = computeTotals(lines, null, 16, 'USD');
    expect(t.lines.map((l) => l.amount)).toEqual([300, 90, 50]);
    expect(t.subtotal).toBe(440);
    expect(t.taxAmount).toBe(62.4); // 16% of 390
    expect(t.total).toBe(502.4);
  });

  it('spreads the invoice discount over the lines before tax', () => {
    const lines = cleanLines([line({ unitAmount: 300 }), line({ unitAmount: 100, taxable: false })], 'USD');
    const t = computeTotals(lines, { type: 'percent', value: 25 }, 10, 'USD');
    expect(t.discountAmount).toBe(100);
    expect(t.taxAmount).toBe(22.5); // 10% of (300 - 75)
    expect(t.total).toBe(322.5);
  });

  it('caps a fixed discount at the subtotal', () => {
    const t = computeTotals(cleanLines([line({ unitAmount: 40 })], 'USD'), { type: 'amount', value: 100 }, 0, 'USD');
    expect(t.discountAmount).toBe(40);
    expect(t.total).toBe(0);
  });

  it('keeps PKR in whole rupees', () => {
    const t = computeTotals(cleanLines([line({ quantity: 3, unitAmount: 3333.4 })], 'PKR'), null, 16, 'PKR');
    expect(t.lines[0].unitAmount).toBe(3333);
    expect(t.subtotal).toBe(9999);
    expect(t.taxAmount).toBe(1600);
    expect(t.total).toBe(11599);
    expect(formatMoney(11599, 'PKR')).toBe('PKR 11,599');
    expect(formatMoney(12.5, 'USD')).toBe('$12.50');
  });

  it('rejects lines an admin must fix, with the line number', () => {
    expect(() => cleanLines([line(), line({ description: ' ' })], 'USD')).toThrow('Line 2: add a description.');
    expect(() => cleanLines([line({ quantity: 0 })], 'USD')).toThrow(InvoiceInputError);
    expect(() => cleanLines([line({ discountPercent: 120 })], 'USD')).toThrow('discount');
    expect(() => cleanDiscount({ type: 'percent', value: 150 })).toThrow(InvoiceInputError);
    expect(cleanDiscount({ type: 'amount', value: 0 })).toBeNull();
  });

  it('moves schedules on by month, quarter and year, keeping month ends', () => {
    const jan31 = new Date(Date.UTC(2027, 0, 31, 5));
    const feb = addInterval(jan31, 'month');
    expect(feb.toISOString()).toBe('2027-02-28T05:00:00.000Z');
    expect(addInterval(feb, 'month', 31).toISOString()).toBe('2027-03-31T05:00:00.000Z');
    expect(addInterval(jan31, 'quarter').toISOString()).toBe('2027-04-30T05:00:00.000Z');
    expect(addInterval(new Date(Date.UTC(2028, 1, 29)), 'year').toISOString()).toBe('2029-02-28T00:00:00.000Z');
  });
});
