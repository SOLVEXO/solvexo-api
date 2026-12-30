import { computeDraftTax, draftTaxAddress } from './draft-tax.util';

const chain = (value: any) => ({ select: () => ({ lean: () => Promise.resolve(value) }) });
const repos = (store: any, variants: any[] = [], exempt: any[] = []) => ({
  storeModel: { findById: () => chain(store) },
  productVariantModel: { find: () => chain(variants) },
  productModel: { find: () => chain([]) },
  collectionModel: { find: () => chain([]) },
  storeCustomerMetaModel: { find: () => chain(exempt) },
});
const line = (over: any = {}) => ({ productId: 'p1', variantId: 'v1', unitPrice: 100, quantity: 2, ...over });
const input = (over: any = {}) => ({ items: [line()], discountAmount: 0, shippingAmount: 0, ...over });

describe('draft order automatic tax', () => {
  it('flat rate, after the discount, plus shipping when the store taxes shipping', async () => {
    expect(await computeDraftTax(repos({ taxRate: 10 }), 's1', input({ discountAmount: 50, shippingAmount: 20 }))).toEqual({ taxAmount: 15, includedTaxAmount: 0 });
    expect((await computeDraftTax(repos({ taxRate: 10, taxShipping: true }), 's1', input({ shippingAmount: 20 }))).taxAmount).toBe(22);
  });
  it('tax-inclusive prices add nothing on top', async () => {
    expect(await computeDraftTax(repos({ taxRate: 25, taxPricesIncludeTax: true }), 's1', input())).toEqual({ taxAmount: 0, includedTaxAmount: 40 });
  });
  it('skips non-taxable variants and custom items', async () => {
    const items = [line(), line({ productId: 'c1', variantId: null, custom: true, taxable: false })];
    expect((await computeDraftTax(repos({ taxRate: 10 }, [{ _id: 'v1', taxable: false }]), 's1', input({ items }))).taxAmount).toBe(0);
    expect((await computeDraftTax(repos({ taxRate: 10 }), 's1', input({ items }))).taxAmount).toBe(20);
  });
  it('nothing for an exempt customer or an unregistered store', async () => {
    expect((await computeDraftTax(repos({ taxRate: 10 }, [], [{ storeId: 's1' }]), 's1', input({ customerId: 'u1' }))).taxAmount).toBe(0);
    expect((await computeDraftTax(repos({ taxRate: 10, taxRegistered: false }), 's1', input())).taxAmount).toBe(0);
  });
  it('uses the region of the address, else of the store country', async () => {
    const store = { taxRate: 0, country: 'PK', taxRegions: [{ country: 'Pakistan', state: null, rate: 18 }] };
    expect((await computeDraftTax(repos(store), 's1', input())).taxAmount).toBe(36);
    expect((await computeDraftTax(repos(store), 's1', input({ shippingAddress: { country: 'France' } }))).taxAmount).toBe(0);
    expect(draftTaxAddress({ country: null }, null).country).toBeNull();
  });
});
