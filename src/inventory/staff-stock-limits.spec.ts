/* eslint-disable prettier/prettier */
import { ForbiddenException } from '@nestjs/common';
import { assertPriceAllowed, staffCan } from '../common/staff-import-limits.util';
import { importStockCsv } from './stock-bulk-import';

describe('staff limits on imports and bulk tools', () => {
  it('owners may do everything; staff only what their role holds', () => {
    expect(staffCan({ role: 'seller' }, 'inventory.approve')).toBe(true);
    expect(staffCan({ role: 'staff', permissions: ['products.create'] }, 'products.edit_price')).toBe(false);
  });

  it('a price change in an import needs the price permission', () => {
    expect(() => assertPriceAllowed(false, { price: 5 })).toThrow(ForbiddenException);
    expect(() => assertPriceAllowed(false, {})).not.toThrow();
  });

  it('a stock row that goes to the approval queue is not reported as updated', async () => {
    const lean = (value: any) => ({ select: () => ({ lean: async () => value }), lean: async () => value });
    const result: any = await importStockCsv(
      {
        repos: {
          storeModel: { findOne: () => Object.assign(Promise.resolve({ _id: 's1', sellerId: 'sel' }), lean({ _id: 's1' })), findById: () => lean({ _id: 's1', sellerId: 'sel' }) },
          productModel: { find: () => lean([{ _id: 'p1' }]) },
          productVariantModel: { find: () => lean([{ _id: 'v1', sku: 'A', stock: 100 }]) },
        },
        adjust: async () => ({ data: { pending: true } }),
      },
      'sel', 's1', 'SKU,Quantity\nA,0\n',
    );
    expect(result.data.updated).toBe(0);
    expect(result.data.skipped).toBe(1);
  });
});
