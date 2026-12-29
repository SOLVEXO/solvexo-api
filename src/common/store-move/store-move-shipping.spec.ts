import { importShippingZones, parsePlainPrice, MovedShipping } from './store-move-shipping';
import { mapWooShipping } from '../../woo-migration/woo-mappers';
import { mapShopifyShipping } from '../../shopify-migration/shopify-mappers';

const woo = (methods: any[], locations: any[] = [{ type: 'country', code: 'PK' }]) =>
  mapWooShipping({ zone: { id: 1, name: 'Pakistan' }, locations, methods, states: { 'PK:PB': 'Punjab' } });
const flat = (cost: string, enabled = true) => ({ method_id: 'flat_rate', enabled, title: 'Flat', settings: { cost: { value: cost } } });
const free = (requires: string, min = '') => ({ method_id: 'free_shipping', enabled: true, title: 'Free', settings: { requires: { value: requires }, min_amount: { value: min } } });

describe('parsePlainPrice', () => {
  it('reads plain numbers only', () => {
    expect(parsePlainPrice('250')).toBe(250);
    expect(parsePlainPrice('1,250.50')).toBe(1250.5);
    expect(parsePlainPrice('10 + [qty] * 2')).toBeNull();
    expect(parsePlainPrice('')).toBeNull();
  });
});

describe('WooCommerce shipping zone mapping', () => {
  it('a flat rate becomes one zone per country, and a state keeps its real name', () => {
    const r = woo([flat('250')], [{ type: 'country', code: 'PK' }, { type: 'state', code: 'PK:PB' }]);
    expect(r.zones).toEqual([
      { country: 'PK', province: null, name: 'Pakistan', price: 250, freeAbove: null },
      { country: 'PK', province: 'Punjab', name: 'Pakistan', price: 250, freeAbove: null },
    ]);
    expect(r.problems).toEqual([]);
  });
  it('free shipping over a minimum becomes the free-shipping threshold next to the flat rate', () => {
    expect(woo([flat('250'), free('min_amount', '5000')]).zones[0]).toMatchObject({ price: 250, freeAbove: 5000 });
  });
  it('unconditional free shipping is price 0', () => {
    expect(woo([flat('250'), free('')]).zones[0]).toMatchObject({ price: 0, freeAbove: null });
  });
  it('a formula cost, a disabled method, pickup and a postcode location are reported, not guessed', () => {
    const r = woo([flat('10 + [qty]'), flat('99', false), { method_id: 'local_pickup', enabled: true }], [{ type: 'postcode', code: '54000' }]);
    expect(r.zones).toEqual([]);
    expect(r.problems.join(' ')).toMatch(/formula/);
    expect(r.problems.join(' ')).toMatch(/pickup/i);
  });
  it('free-only-above-a-minimum is imported as free with a warning, never silently', () => {
    const r = woo([free('min_amount', '3000')]);
    expect(r.zones[0]).toMatchObject({ price: 0 });
    expect(r.problems.join(' ')).toMatch(/free at any amount/);
  });
});

describe('WooCommerce zone with no locations (applies everywhere)', () => {
  it('is handed over as worldwide with its plain price, not dropped', () => {
    const r = woo([flat('0'), free('')], []);
    expect(r.zones).toEqual([]);
    expect(r.worldwide).toEqual({ name: 'Pakistan', price: 0, freeAbove: null });
  });
  it('a zone whose only location is unusable (postcode) is still NOT worldwide', () => {
    expect(woo([flat('99')], [{ type: 'postcode', code: '54000' }]).worldwide).toBe(undefined);
  });
});

describe('Shopify delivery profile mapping', () => {
  const profile = (methods: any[], countries: any[] = [{ code: { countryCode: 'PK', restOfWorld: false }, provinces: [] }], extra: any = {}) => ({
    default: true, name: 'General',
    profileLocationGroups: [{ locationGroupZones: { nodes: [{ zone: { name: 'Domestic', countries }, methodDefinitions: { nodes: methods } }] } }],
    ...extra,
  });
  const rate = (amount: string, conds: any[] = [], currencyCode = 'PKR') => ({ name: 'Rate', active: true, rateProvider: { __typename: 'DeliveryRateDefinition', price: { amount, currencyCode } }, methodConditions: conds });
  it('a plain rate becomes a country zone; free over a minimum becomes the threshold', () => {
    const [z] = mapShopifyShipping(profile([rate('250'), rate('0', [{ field: 'TOTAL_PRICE', operator: 'GREATER_THAN_OR_EQUAL_TO', conditionCriteria: { amount: '5000' } }])]), 'PKR');
    expect(z.zones).toEqual([{ country: 'PK', province: null, name: 'Domestic', price: 250, freeAbove: 5000 }]);
  });
  it('provinces, other currencies, weight rates, rest-of-world and custom profiles are handled honestly', () => {
    const [p] = mapShopifyShipping(profile([rate('300')], [{ code: { countryCode: 'PK' }, provinces: [{ name: 'Sindh', code: 'SD' }] }]), 'PKR');
    expect(p.zones[0]).toMatchObject({ country: 'PK', province: 'Sindh', price: 300 });
    expect(mapShopifyShipping(profile([rate('5', [], 'USD')]), 'PKR')[0].zones).toEqual([]);
    expect(mapShopifyShipping(profile([rate('5', [{ field: 'TOTAL_WEIGHT', operator: 'LESS_THAN_OR_EQUAL_TO', conditionCriteria: { value: 2 } }])]), 'PKR')[0].problems.join(' ')).toMatch(/weight or order value/);
    expect(mapShopifyShipping(profile([rate('5')], [{ code: { restOfWorld: true } }]), 'PKR')[0].zones[0]).toMatchObject({ country: 'Rest of world', price: 5 });
    expect(mapShopifyShipping({ default: false, name: 'Heavy' }, 'PKR')[0].problems.join(' ')).toMatch(/product-specific/);
  });
});

describe('importShippingZones', () => {
  const run = async (items: MovedShipping[], existing: string[] = []) => {
    const created: any[] = [], problems: string[] = [], seen = { created: 0, skipped: 0, failed: 0 };
    async function* gen() { for (const i of items) yield i; }
    await importShippingZones({
      step: 'shipping', items: gen(),
      shipping: { existingKeys: async () => new Set(existing), create: async (z) => { created.push(z); } },
      progress: async (_s, p) => { Object.assign(seen, { created: p.created ?? seen.created, failed: p.failed ?? seen.failed }); },
      problem: async (_s, ref, msg) => { problems.push(`${ref}: ${msg}`); },
    });
    return { created, problems, seen };
  };
  const zone = (country: string, province: string | null = null) => ({ country, province, name: 'Z', price: 100, freeAbove: null });

  it('creates zones with the country name expanded, reports source problems, and never repeats a country', async () => {
    const r = await run([{ ref: 'A', zones: [zone('PK'), zone('pk')], problems: ['note'] }]);
    expect(r.created).toHaveLength(1);
    expect(r.created[0].country).toBe('Pakistan');
    expect(r.problems).toContain('A: note');
  });
  it('leaves a zone the seller already has exactly as it is', async () => {
    const r = await run([{ ref: 'A', zones: [zone('Pakistan')], problems: [] }], ['pakistan||']);
    expect(r.created).toEqual([]);
  });
  it('a worldwide source zone is made for the store country, with a note; without a store country it is not guessed', async () => {
    const items: MovedShipping[] = [{ ref: 'W', zones: [], problems: [], worldwide: { name: 'Everywhere', price: 0, freeAbove: null } }];
    const made: any[] = [], problems: string[] = [];
    async function* gen() { for (const i of items) yield i; }
    const go = (storeCountry?: () => Promise<string | null>) => importShippingZones({
      step: 'shipping', items: gen(), storeCountry,
      shipping: { existingKeys: async () => new Set<string>(), create: async (z) => { made.push(z); } },
      progress: async () => undefined, problem: async (_s, ref, msg) => { problems.push(`${ref}: ${msg}`); },
    });
    await go(async () => 'PK');
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ country: 'Pakistan', name: 'Everywhere', price: 0 });
    expect(problems.join(' ')).toMatch(/made for your store country/);
    made.length = 0;
    await go(async () => null);
    expect(made).toEqual([]);
  });
  it('a country it does not recognise is a problem for that zone only', async () => {
    const r = await run([{ ref: 'A', zones: [zone('ZZ'), zone('Pakistan')], problems: [] }]);
    expect(r.created).toHaveLength(1);
    expect(r.problems.some((p) => /not a recognised country/.test(p))).toBe(true);
  });
});
