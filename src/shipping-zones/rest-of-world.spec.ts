import { countriesServedElsewhere, isRestOfWorld, restOfWorldCovers } from './shipping-zone-match.util';

describe('Rest of world zone', () => {
  const row = { country: 'Rest of world', profileId: null };
  const zones = [row, { country: 'Pakistan', profileId: null }, { country: 'United Kingdom', profileId: 'p2' }, { country: 'Germany', profileId: null, zoneType: 'pickup' }];

  it('knows itself', () => {
    expect(isRestOfWorld({ country: ' rest of WORLD ' })).toBe(true);
    expect(isRestOfWorld({ country: 'Pakistan' })).toBe(false);
  });
  it('serves only countries no other shipping zone of the same profile names', () => {
    const served = countriesServedElsewhere(row, zones);
    expect(served).toEqual(['PK']);
    expect(restOfWorldCovers({ country: 'PK' }, served)).toBe(false);
    expect(restOfWorldCovers({ country: 'Pakistan' }, served)).toBe(false);
    expect(restOfWorldCovers({ country: 'France' }, served)).toBe(true);
    expect(restOfWorldCovers({ country: '' }, served)).toBe(false);
  });
});
