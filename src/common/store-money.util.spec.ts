/* eslint-disable prettier/prettier */
import { applyStoreMoneyFormat, formatStoreMoney } from './store-money.util';

describe('formatStoreMoney', () => {
  it('follows the price format', () => {
    expect(formatStoreMoney(1250, 'PKR')).toBe('Rs 1,250');
    expect(formatStoreMoney(1250, 'PKR', 'code')).toBe('PKR 1,250');
    expect(formatStoreMoney(1250, 'pkr', 'symbol_code')).toBe('Rs 1,250 PKR');
    expect(formatStoreMoney(12.5, 'USD')).toBe('$ 12.50');
    expect(formatStoreMoney(12, 'AED', 'symbol_code')).toBe('AED 12.00');
    expect(formatStoreMoney(1250.5, 'PKR')).toBe('Rs 1,250.50');
  });
});

describe('applyStoreMoneyFormat', () => {
  it('rewrites both ways callers write amounts, and nothing else', () => {
    const out = applyStoreMoneyFormat({
      total: '1250.00 PKR', amountDue: 'USD 1,200.5', change: 'The balance changed from USD 10 to USD 25.',
      itemList: 'Pack 5 ALL — 100.00 PKR\nMug × 2 — 9.00 USD (Pre-order)', orderNumber: 'USD 1', refundAmount: null,
    }, 'code');
    expect(out.total).toBe('PKR 1,250');
    expect(out.amountDue).toBe('USD 1,200.50');
    expect(out.change).toBe('The balance changed from USD 10.00 to USD 25.00.');
    expect(out.itemList).toBe('Pack 5 ALL — PKR 100\nMug × 2 — USD 9.00 (Pre-order)');
    expect(out.orderNumber).toBe('USD 1');
    expect(out.refundAmount).toBeNull();
  });
});
