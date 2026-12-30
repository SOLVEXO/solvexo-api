import { attachRuleVariants, extraRuleChecks } from './collection-rules.util';
import { productInCollection } from '../checkout/coupon-targets.util';
import { collectionIdsForProduct } from '../tax/tax-rules.util';

const product = { id: 'p1', categoryId: null, tags: [] as string[], name: 'Tee', vendor: 'Acme', merchantType: 'Shirts', variants: [{ price: 500, stock: 0 }, { price: 900, stock: 3, committedStock: 1 }] };
const auto = (rules: any) => ({ _id: 'c1', type: 'automatic', rules });

describe('collection conditions: vendor, type, price, stock', () => {
  it('each condition on its own, case-insensitive for words', () => {
    expect(extraRuleChecks({ vendor: ' acme ' }, product)).toEqual([true]);
    expect(extraRuleChecks({ productType: 'Hats' }, product)).toEqual([false]);
    expect(extraRuleChecks({ priceMin: 800, priceMax: 1000 }, product)).toEqual([true]);
    expect(extraRuleChecks({ priceMin: 600, priceMax: 800 }, product)).toEqual([false]);
    expect(extraRuleChecks({ inStock: true }, product)).toEqual([true]);
    expect(extraRuleChecks({ inStock: true }, { variants: [{ stock: 1, committedStock: 1 }] })).toEqual([false]);
    expect(extraRuleChecks({}, product)).toEqual([]);
  });
  it('discount codes and tax overrides use the same conditions', () => {
    const all = auto({ matchType: 'all', vendor: 'Acme', priceMax: 600 });
    const none = auto({ matchType: 'all', vendor: 'Other', priceMax: 600 });
    expect(productInCollection(product, all)).toBe(true);
    expect(productInCollection(product, none)).toBe(false);
    expect(collectionIdsForProduct(product, [all, { ...none, _id: 'c2' }])).toEqual(['c1']);
  });
  it('loads variants only when a price or stock condition exists', async () => {
    const find = jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve([{ productId: 'p1', price: 5 }]) }) }));
    const facts: any = {};
    await attachRuleVariants({ find }, [{ id: 'p1', facts }], [auto({ vendor: 'x' })]);
    expect(find).not.toHaveBeenCalled();
    await attachRuleVariants({ find }, [{ id: 'p1', facts }], [auto({ priceMin: 1 })]);
    expect(facts.variants).toHaveLength(1);
  });
});
