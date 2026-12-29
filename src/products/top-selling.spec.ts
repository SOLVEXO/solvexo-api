/* eslint-disable prettier/prettier */
import { Types } from 'mongoose';
import { ProductsService } from './products.service';

jest.mock('@/analytics/utils/order-aggregation.util', () => ({ aggregateProductSales: jest.fn() }));
import { aggregateProductSales } from '@/analytics/utils/order-aggregation.util';

describe('trending and best sellers on a store with orders brought over from another platform', () => {
  it('skips order lines that point at no store product instead of throwing on their ids', async () => {
    const a = new Types.ObjectId(); const b = new Types.ObjectId();
    (aggregateProductSales as jest.Mock).mockResolvedValue([
      { productId: 'woocommerce:11997', unitsSold: 900 },
      { productId: 'woocommerce:fee', unitsSold: 500 },
      { productId: a.toString(), unitsSold: 7 },
      { productId: b, unitsSold: 12 },
    ]);
    const find = jest.fn(() => ({ lean: async () => [{ _id: a }, { _id: b }] }));
    const db: any = { repositories: { orderModel: {}, productModel: { find } } };
    const svc: any = new (ProductsService as any)(db);
    jest.spyOn(svc, 'attachVariantsAndPricing').mockImplementation(async (p: any) => p);

    const res = await svc.getTrendingProducts('store1', 5);
    expect(find).toHaveBeenCalledWith({ _id: { $in: [b.toString(), a.toString()] }, storeId: 'store1', status: 'active', isDelete: false });
    expect(res.data.products.map((p: any) => p._id)).toEqual([b, a]);
  });

  it('gives every product the card price of its cheapest variant', async () => {
    const id = new Types.ObjectId();
    (aggregateProductSales as jest.Mock).mockResolvedValue([{ productId: id.toString(), unitsSold: 1 }]);
    const rows = <T>(list: T[]) => ({ lean: async () => list });
    const db: any = {
      repositories: {
        orderModel: {},
        productModel: { find: () => rows([{ _id: id, type: 'physical' }]) },
        productVariantModel: { find: () => rows([{ _id: 'v2', productId: id.toString(), price: 900, stock: 0 }, { _id: 'v1', productId: id.toString(), price: 500, compareAtPrice: 700, stock: 3, costPrice: 200, costPriceMinor: 20000 }]) },
        sellerModel: { find: () => ({ select: () => rows([]) }) },
      },
    };
    const svc: any = new (ProductsService as any)(db);

    const res = await svc.getTrendingProducts('store1', 5);
    expect(res.data.products[0]).toMatchObject({ defaultVariantPrice: 500, compareAtPrice: 700, variantId: 'v1', inStock: true });
    expect(JSON.stringify(res.data.products)).not.toContain('costPrice');
  });

  it('returns nothing when every sale is such a line', async () => {
    (aggregateProductSales as jest.Mock).mockResolvedValue([{ productId: 'woocommerce:1', unitsSold: 3 }]);
    const find = jest.fn();
    const svc: any = new (ProductsService as any)({ repositories: { orderModel: {}, productModel: { find } } });
    expect(await svc.getBestSellers('store1')).toEqual({ success: true, data: { products: [] } });
    expect(find).not.toHaveBeenCalled();
  });
});
