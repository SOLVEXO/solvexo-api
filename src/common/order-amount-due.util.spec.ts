import { orderAmountDue } from './order-amount-due.util';

const line = (totalPrice: number, status = 'pending', taxUSD = 0) => ({ totalPrice, taxUSD, status });

describe('orderAmountDue', () => {
  it('is the order total when nothing was cancelled', () => {
    expect(orderAmountDue({ totalAmount: 7000, sellerOrders: [{ items: [line(4500), line(2300)] }] })).toBe(7000);
  });
  it('takes a cancelled line and its tax off', () => {
    expect(orderAmountDue({ totalAmount: 7000, sellerOrders: [{ items: [line(1600, 'cancelled', 200), line(5000)] }] })).toBe(5200);
  });
  it('does not take off a line an order edit already removed (price 0)', () => {
    expect(orderAmountDue({ totalAmount: 5200, sellerOrders: [{ items: [line(0, 'cancelled'), line(5000)] }] })).toBe(5200);
  });
});
