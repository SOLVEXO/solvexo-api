import { ProductType, SellerType } from './schemas/store.schema';
import { buildSellerPersonalization, defaultProductTypesFor, CAPABILITIES, SELLER_PROFILES } from './seller-personalization';

const none = { physicalProducts: 0, digitalProducts: 0, suppliers: 0 };

describe('seller personalization', () => {
  it('every seller type has a profile (no type is decorative)', () => {
    for (const t of Object.values(SellerType)) expect(SELLER_PROFILES[t]).toBeDefined();
  });

  it('creator is guided to a first digital product and digital themes', () => {
    const r = buildSellerPersonalization({ sellerType: SellerType.CREATOR, productTypes: [ProductType.DIGITAL_DOWNLOADS] }, none);
    expect(r.focusTasks.map(t => t.id)).toEqual(['first_product_digital']);
    expect(r.themeCategories).toContain('digital_products');
  });

  it('educator is guided to courses first', () => {
    const r = buildSellerPersonalization({ sellerType: SellerType.EDUCATOR, productTypes: [ProductType.EDUCATIONAL_RESOURCES] }, none);
    expect(r.focusTasks[0].id).toBe('first_course');
    expect(r.themeCategories[0]).toBe('education');
  });

  it('retailer gets physical + shipping; brand also gets the POS app suggestion', () => {
    const retailer = buildSellerPersonalization({ sellerType: SellerType.RETAILER, productTypes: [ProductType.PHYSICAL_PRODUCTS] }, none);
    expect(retailer.focusTasks.map(t => t.id)).toEqual(['first_product_physical', 'shipping']);
    expect(retailer.recommendedApps).toEqual([]);
    const brand = buildSellerPersonalization({ sellerType: SellerType.BRAND_BUSINESS, productTypes: [] }, none);
    expect(brand.recommendedApps).toEqual([{ id: 'pos', reason: 'seller_type' }]);
  });

  it('reseller is pointed at suppliers (restocking), never at dropshipping', () => {
    const r = buildSellerPersonalization({ sellerType: SellerType.FREELANCER, productTypes: [] }, none);
    expect(r.focusTasks[0].id).toBe('first_supplier');
    expect(CAPABILITIES.find(c => c.id === 'dropshipping')?.status).toBe('coming_soon');
  });

  it('task completion comes from real counts only', () => {
    const r = buildSellerPersonalization(
      { sellerType: SellerType.RETAILER, productTypes: [ProductType.PHYSICAL_PRODUCTS] },
      { physicalProducts: 3, digitalProducts: 0, suppliers: 0 },
    );
    expect(r.focusTasks.find(t => t.id === 'first_product_physical')?.done).toBe(true);
    expect(r.focusTasks.find(t => t.id === 'shipping')?.done).toBeNull();
  });

  it('selling categories add guidance independent of seller type, and POS stays a separate app', () => {
    const r = buildSellerPersonalization(
      { sellerType: SellerType.CREATOR, productTypes: [ProductType.DIGITAL_DOWNLOADS, ProductType.PHYSICAL_PRODUCTS, ProductType.IN_PERSON_POS] },
      none,
    );
    expect(r.focusTasks.map(t => t.id)).toEqual(expect.arrayContaining(['first_product_digital', 'first_product_physical', 'shipping']));
    expect(r.recommendedApps).toEqual([{ id: 'pos', reason: 'product_type' }]);
    expect(CAPABILITIES.find(c => c.id === 'pos')?.status).toBe('separate_app');
  });

  it('a services / appointments seller gets the first-service task, done only once a service is live', () => {
    const type = { sellerType: SellerType.MIX, productTypes: [ProductType.SERVICES_BOOKINGS] };
    const before = buildSellerPersonalization(type, { ...none, services: 0 });
    expect(before.focusTasks.find(t => t.id === 'first_service')?.done).toBe(false);
    expect(before.themeCategories).toContain('services');
    const after = buildSellerPersonalization(type, { ...none, services: 1 });
    expect(after.focusTasks.find(t => t.id === 'first_service')?.done).toBe(true);
    expect(CAPABILITIES.find(c => c.id === 'services_bookings')?.status).toBe('available');
  });

  it('legacy stores with missing values still work', () => {
    const r = buildSellerPersonalization({ sellerType: undefined, productTypes: undefined, enabledTools: undefined }, none);
    expect(r.sellerType).toBeNull();
    expect(r.productTypes).toEqual([]);
    expect(r.themeCategories).toEqual(['general']);
    const bogus = buildSellerPersonalization({ sellerType: 'individual' as unknown as SellerType, productTypes: null }, none);
    expect(bogus.sellerType).toBeNull();
  });

  it('seller-type defaults pre-tick the matching category (mix pre-ticks nothing)', () => {
    expect(defaultProductTypesFor(SellerType.CREATOR)).toEqual([ProductType.DIGITAL_DOWNLOADS]);
    expect(defaultProductTypesFor(SellerType.EDUCATOR)).toEqual([ProductType.EDUCATIONAL_RESOURCES]);
    expect(defaultProductTypesFor(SellerType.MIX)).toEqual([]);
    expect(defaultProductTypesFor(null)).toEqual([]);
  });
});

describe('digital kinds', () => {
  const { DigitalKind } = require('./schemas/store.schema');
  const { digitalTabOrderFor, normalizeDigitalKinds, DEFAULT_DIGITAL_KINDS, DIGITAL_KIND_PROFILES } = require('./seller-personalization');

  it('every kind has a profile', () => {
    for (const k of Object.values(DigitalKind)) expect(DIGITAL_KIND_PROFILES[k as string]).toBeDefined();
  });

  it('software and key sellers are guided to license keys / key stock, with real done-signals', () => {
    const sw = buildSellerPersonalization({ sellerType: SellerType.CREATOR, productTypes: [ProductType.DIGITAL_DOWNLOADS], digitalKinds: [DigitalKind.SOFTWARE, DigitalKind.KEYS_VOUCHERS] }, { ...none, licenseProducts: 1, keyStockProducts: 0 });
    const task = (id: string) => sw.focusTasks.find(t => t.id === id);
    expect(task('enable_license_keys')?.done).toBe(true);
    expect(task('load_key_stock')?.done).toBe(false);
    expect(sw.digitalKinds).toEqual([DigitalKind.SOFTWARE, DigitalKind.KEYS_VOUCHERS]);
  });

  it('course and membership sellers get their tasks; ebook sellers just the first product', () => {
    const c = buildSellerPersonalization({ sellerType: SellerType.EDUCATOR, productTypes: [], digitalKinds: [DigitalKind.COURSES, DigitalKind.MEMBERSHIPS] }, none);
    expect(c.focusTasks.map(t => t.id)).toContain('first_course');
    expect(c.focusTasks.map(t => t.id)).toContain('first_membership_plan');
    const e = buildSellerPersonalization({ sellerType: SellerType.CREATOR, productTypes: [], digitalKinds: [DigitalKind.EBOOKS_PRINTABLES] }, none);
    expect(e.focusTasks.map(t => t.id)).toContain('first_product_digital');
    expect(e.focusTasks.map(t => t.id)).not.toContain('enable_license_keys');
  });

  it('brings the relevant Digital tabs forward and never drops one', () => {
    const order = digitalTabOrderFor([DigitalKind.COURSES]);
    expect(order[0]).toBe('overview');
    expect(order[1]).toBe('courses');
    expect([...order].sort()).toEqual(['courses', 'licenses', 'log', 'overview', 'plans', 'reports', 'subscribers']);
    expect(digitalTabOrderFor([])).toEqual(['overview', 'plans', 'subscribers', 'courses', 'licenses', 'reports', 'log']);
    expect(digitalTabOrderFor([DigitalKind.MEMBERSHIPS, DigitalKind.SOFTWARE]).slice(0, 4)).toEqual(['overview', 'plans', 'subscribers', 'licenses']);
  });

  it('legacy stores without digitalKinds work', () => {
    const r = buildSellerPersonalization({ sellerType: SellerType.CREATOR, productTypes: [ProductType.DIGITAL_DOWNLOADS] }, none);
    expect(r.digitalKinds).toEqual([]);
    expect(r.digitalTabOrder[0]).toBe('overview');
  });

  it('validates what the client sends', () => {
    expect(normalizeDigitalKinds(['courses', 'courses', 'software'])).toEqual(['courses', 'software']);
    expect(normalizeDigitalKinds([])).toEqual([]);
    expect(() => normalizeDigitalKinds('courses')).toThrow();
    expect(() => normalizeDigitalKinds(['nope'])).toThrow('Unknown digital kind');
    expect(() => normalizeDigitalKinds([{ $gt: '' }])).toThrow();
  });

  it('creators and educators have sensible pre-ticks', () => {
    expect(DEFAULT_DIGITAL_KINDS[SellerType.CREATOR]).toEqual(['ebooks_printables']);
    expect(DEFAULT_DIGITAL_KINDS[SellerType.EDUCATOR]).toEqual(['courses']);
    expect(DEFAULT_DIGITAL_KINDS[SellerType.RETAILER] === undefined).toBe(true);
  });
});
