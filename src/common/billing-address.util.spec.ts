import { cleanBillingAddress } from './billing-address.util';

const ok = { recipientName: ' Ali ', addressLine1: '1 Mall Road', city: 'Lahore', country: 'Pakistan' };

describe('cleanBillingAddress', () => {
  it('null means same as shipping', () => {
    expect(cleanBillingAddress(null)).toBeNull();
    expect(cleanBillingAddress(undefined)).toBeNull();
  });
  it('trims, fills the optional parts and drops anything else', () => {
    expect(cleanBillingAddress({ ...ok, isAdmin: true })).toEqual({ ...ok, recipientName: 'Ali', phoneNumber: '', addressLine2: null, state: '', zipCode: '' });
  });
  it('refuses an incomplete or wrong-typed address', () => {
    expect(() => cleanBillingAddress({ ...ok, city: ' ' })).toThrow('city');
    expect(() => cleanBillingAddress({ ...ok, country: { $ne: null } })).toThrow('country');
    expect(() => cleanBillingAddress('x')).toThrow();
  });
});
