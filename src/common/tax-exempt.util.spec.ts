import { taxExemptStoreIds } from './tax-exempt.util';

const model = (rows: any[]) => ({ find: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve(rows) }) })) });

describe('taxExemptStoreIds', () => {
  it('asks only for this customer in these stores', async () => {
    const m = model([{ storeId: 's1' }]);
    expect([...(await taxExemptStoreIds(m, 'u1', ['s1', 's2']))]).toEqual(['s1']);
    expect(m.find).toHaveBeenCalledWith({ userId: 'u1', storeId: { $in: ['s1', 's2'] }, taxExempt: true });
  });
  it('nobody is exempt without a signed-in customer', async () => {
    const m = model([{ storeId: 's1' }]);
    expect((await taxExemptStoreIds(m, null, ['s1'])).size).toBe(0);
    expect(m.find).not.toHaveBeenCalled();
  });
});
