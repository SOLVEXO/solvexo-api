import { ProductsService } from './products.service';

// keysSoldOut is private; the service is built with only the dependency it needs.
const build = (keyStockModel: any) => new (ProductsService as any)(null, null, null, null, null, null, null, null, keyStockModel) as any;
const keyProduct = { _id: 'p1', storeId: 's1', type: 'digital', digital: { keyStock: { enabled: true } } };

/** A key-stock model whose count is fixed; remembers what it was asked. */
const model = (count: number | Error) => {
  const asked: any[] = [];
  return {
    asked,
    countDocuments: async (filter: any) => {
      asked.push(filter);
      if (count instanceof Error) throw count;
      return count;
    },
  };
};

describe('ProductsService.keysSoldOut', () => {
  it('is true only when a key-stock product has no unsold key', async () => {
    const none = model(0);
    expect(await build(none).keysSoldOut(keyProduct)).toBe(true);
    expect(none.asked).toEqual([{ storeId: 's1', productId: 'p1', status: 'available' }]);
    expect(await build(model(3)).keysSoldOut(keyProduct)).toBe(false);
  });

  it('an ordinary digital or physical product never asks the key stock and is never flagged', async () => {
    const m = model(0);
    const svc = build(m);
    expect(await svc.keysSoldOut({ ...keyProduct, digital: { keyStock: { enabled: false } } })).toBe(false);
    expect(await svc.keysSoldOut({ ...keyProduct, type: 'physical' })).toBe(false);
    expect(m.asked.length).toBe(0);
  });

  it('a missing model or a failed lookup keeps the product buyable (checkout still refuses without a key)', async () => {
    expect(await build(undefined).keysSoldOut(keyProduct)).toBe(false);
    expect(await build(model(new Error('db down'))).keysSoldOut(keyProduct)).toBe(false);
  });
});
