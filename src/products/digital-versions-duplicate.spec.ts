/* eslint-disable prettier/prettier */
/**
 * Merge guard: `rethrowDuplicate` is async (it looks the clashing barcode up), so every caller must `throw await` it.
 * setDigitalVersions (from main) used to call it bare — the duplicate error was swallowed and the method reported success.
 */
import 'reflect-metadata';
import { ConflictException } from '@nestjs/common';
import { ProductsService } from './products.service';

const mk = () => {
  const lean = (v: any) => ({ lean: async () => v });
  const repos: any = {
    productModel: { findOne: () => lean({ _id: 'p1', type: 'digital', storeId: 's1', digital: { files: [{ name: 'a.pdf' }] } }) },
    productVariantModel: { find: () => lean([{ _id: 'v1', sku: 'SKU-1', currency: 'USD' }]) },
  };
  const svc: any = new (ProductsService as any)({ repositories: repos }, {}, {}, {}, {}, {}, {}, {});
  return svc as ProductsService & Record<string, any>;
};
const body = { versions: [{ id: 'v1', price: 500 }] };

describe('setDigitalVersions duplicate handling', () => {
  it('a duplicate SKU (Mongo 11000) becomes a 409, it is not swallowed', async () => {
    const svc = mk();
    jest.spyOn(svc as any, 'withTransaction').mockRejectedValue({ code: 11000, keyPattern: { storeId: 1, sku: 1 } });
    await expect(svc.setDigitalVersions('seller1', 'p1', body)).rejects.toBeInstanceOf(ConflictException);
  });
  it('any other error from the transaction still propagates', async () => {
    const svc = mk();
    const boom = new Error('boom');
    jest.spyOn(svc as any, 'withTransaction').mockRejectedValue(boom);
    await expect(svc.setDigitalVersions('seller1', 'p1', body)).rejects.toBe(boom);
  });
});
