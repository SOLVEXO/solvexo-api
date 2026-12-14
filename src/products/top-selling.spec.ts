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

  it('returns nothing when every sale is such a line', async () => {
    (aggregateProductSales as jest.Mock).mockResolvedValue([{ productId: 'woocommerce:1', unitsSold: 3 }]);
    const find = jest.fn();
    const svc: any = new (ProductsService as any)({ repositories: { orderModel: {}, productModel: { find } } });
    expect(await svc.getBestSellers('store1')).toEqual({ success: true, data: { products: [] } });
    expect(find).not.toHaveBeenCalled();
  });
});
