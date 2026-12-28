import { model } from 'mongoose';
import { OrderShippingAddressSchema } from './schemas/order.schema';

// Checkout lets the buyer leave State and Postal code blank, so the order snapshot must accept that.
describe('order shipping address', () => {
  const Address = model('OrderShippingAddressSpec', OrderShippingAddressSchema);
  const base = {
    recipientName: 'Sana Ali',
    phoneNumber: '03001234567',
    addressLine1: 'House 99',
    city: 'Karachi',
  };

  it('accepts a blank state and postal code', () => {
    expect(
      new Address({ ...base, state: '', zipCode: '' }).validateSync(),
    ).toBe(undefined);
    expect(new Address(base).validateSync()).toBe(undefined);
  });

  it('still requires the city', () => {
    const error = new Address({ ...base, city: '' }).validateSync();
    expect(Object.keys(error?.errors ?? {})).toEqual(['city']);
  });
});
