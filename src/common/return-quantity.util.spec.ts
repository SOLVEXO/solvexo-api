import { isPartialReturn, returnQty, returnedPortion, wholeLineReturned } from './return-quantity.util';

describe('partial-quantity returns', () => {
  const line = { quantity: 4, totalPrice: 100, taxUSD: 10, giftCardDiscountUSD: 8, price: 25 };

  it('treats no quantity, or an impossible one, as the whole line', () => {
    for (const q of [null, undefined, 0, 4, 9]) expect(returnQty({ quantity: 4, returnQuantity: q })).toBe(4);
    expect(returnedPortion(line)).toBe(line);
  });
  it('scales money to the returned units and keeps the unit price', () => {
    const part = returnedPortion({ ...line, returnQuantity: 1 });
    expect([part.quantity, part.totalPrice, part.taxUSD, part.giftCardDiscountUSD, part.price]).toEqual([1, 25, 2.5, 2, 25]);
    expect(isPartialReturn({ quantity: 4, returnQuantity: 1 })).toBe(true);
  });
  it('a partly refunded line is not a fully returned line', () => {
    expect(wholeLineReturned({ quantity: 4, returnQuantity: 1, returnStatus: 'refunded' })).toBe(false);
    expect(wholeLineReturned({ quantity: 4, returnStatus: 'refunded' })).toBe(true);
  });
});
