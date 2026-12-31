import { ratesForGroup } from './shipping-estimate.util';

const zone = (over: Record<string, unknown>) => ({ zoneType: 'shipping', rateType: 'flat', country: 'Pakistan', shippingPrice: 200, ...over });
const cart = { subtotal: 1000, weightKg: 1 };

describe('ratesForGroup', () => {
  it('offers only zones that serve the address, cheapest first', () => {
    const zones = [zone({ name: 'Express', shippingPrice: 400 }), zone({ name: 'Standard' }), zone({ name: 'UAE', country: 'United Arab Emirates' })];
    expect(ratesForGroup(zones, zones, { country: 'PK' }, cart)).toEqual([{ name: 'Standard', price: 200 }, { name: 'Express', price: 400 }]);
  });

  it('leaves out pickup, distance-limited local delivery and options below their minimum order', () => {
    const zones = [zone({ zoneType: 'pickup' }), zone({ zoneType: 'local_delivery', radiusKm: 5 }), zone({ minOrderAmount: 5000 })];
    expect(ratesForGroup(zones, zones, { country: 'PK' }, cart)).toEqual([]);
  });

  it('uses the rest-of-world rate only for countries no other zone names', () => {
    const zones = [zone({}), zone({ name: 'World', country: 'Rest of world', shippingPrice: 900 })];
    expect(ratesForGroup(zones, zones, { country: 'US' }, cart)).toEqual([{ name: 'World', price: 900 }]);
    expect(ratesForGroup(zones, zones, { country: 'PK' }, cart)).toEqual([{ name: 'Shipping', price: 200 }]);
  });
});
