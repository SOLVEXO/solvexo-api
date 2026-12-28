/* eslint-disable prettier/prettier */
import { localAreaMatch, zoneCoversAddress } from './shipping-zone-match.util';
import { sameDestination } from '../shipping-rates/shipping-rates.service';

describe('a shipping option must cover the buyer address', () => {
  const lahore = { country: 'Pakistan', province: 'Punjab', city: 'Lahore' };

  it('matches country (name or code) and the narrowed city or province', () => {
    expect(zoneCoversAddress(lahore, { country: 'PK', city: 'lahore' })).toBe(true);
    expect(zoneCoversAddress(lahore, { country: 'PK', city: 'Karachi', state: 'Punjab' })).toBe(false);
    expect(zoneCoversAddress({ country: 'Pakistan' }, { country: 'US' })).toBe(false);
    expect(zoneCoversAddress({ country: 'Pakistan' }, { country: null })).toBe(false);
    expect(zoneCoversAddress({ country: 'Pakistan', province: 'Sindh' }, { country: 'PK', state: 'Punjab' })).toBe(false);
    expect(zoneCoversAddress({ country: 'Pakistan', province: 'Sindh' }, { country: 'PK', state: '' })).toBe(true);
  });

  it('keeps local delivery to the named area', () => {
    expect(localAreaMatch({ city: 'DHA' }, { city: 'Lahore', addressLine1: 'Phase 5, DHA' })).toBe(true);
    expect(localAreaMatch({ city: 'Lahore' }, { city: 'Karachi' })).toBe(false);
  });

  it('a live rate quoted for another postcode or country is refused', () => {
    expect(sameDestination({ zip: '94103-1234', country: 'US' }, { zip: '94103', country: 'United States' })).toBe(true);
    expect(sameDestination({ zip: '94103', country: 'US' }, { zip: '10001', country: 'US' })).toBe(false);
    expect(sameDestination({ zip: '', country: 'US' }, { zip: '', country: 'GB' })).toBe(false);
  });
});
