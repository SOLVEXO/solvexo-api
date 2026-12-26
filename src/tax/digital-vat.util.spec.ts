import { digitalVatRate } from './digital-vat.util';

const item = { taxable: true };

describe('EU / UK VAT on digital goods', () => {
  it('uses the buyer country rate when the seller set none', () => {
    expect(digitalVatRate({ taxRate: 0 }, 'DE', { country: 'DE' }, item)).toBe(19);
    expect(digitalVatRate({ taxRate: 5 }, 'GB', { country: 'GB' }, item)).toBe(20);
  });

  it('a seller region for that country wins', () => {
    const cfg = { taxRegions: [{ country: 'DE', state: null, rate: 7 }] } as any;
    expect(digitalVatRate(cfg, 'DE', { country: 'DE' }, item)).toBe(7);
  });

  it('leaves other countries and non-taxable items alone', () => {
    expect(digitalVatRate({ taxRate: 5 }, 'US', { country: 'US' }, item)).toBe(5);
    expect(digitalVatRate({ taxRate: 5 }, 'DE', { country: 'DE' }, { taxable: false })).toBe(0);
  });
});
