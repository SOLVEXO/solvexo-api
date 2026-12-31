import { SeoBulkService } from './seo-bulk.service';

function make(matched = 1) {
  const writes: any[] = [];
  const model = { bulkWrite: async (ops: any[]) => { writes.push(...ops); return { matchedCount: matched }; } };
  const db: any = { repositories: { productModel: model, collectionModel: model, categoryModel: model, storePageModel: model } };
  const service = new SeoBulkService(db, { log: async () => undefined } as any, { invalidate: async () => undefined } as any);
  return { service, writes };
}

describe('bulk SEO save', () => {
  it('always writes inside the store, and only the fields that were sent', async () => {
    const { service, writes } = make();
    await service.save('S1', [{ type: 'product', id: 'a'.repeat(24), metaTitle: '  ' }], { id: 'u' });
    expect(writes[0].updateOne.filter).toEqual({ storeId: 'S1', isDelete: false, _id: 'a'.repeat(24) });
    const set = writes[0].updateOne.update.$set;
    expect(set['seo.metaTitle']).toBeNull();
    expect(Object.keys(set).sort()).toEqual(['seo.metaTitle', 'seo.updatedAt']);
  });

  it('only custom pages can be edited as pages', async () => {
    const { service, writes } = make();
    await service.save('S1', [{ type: 'page', id: 'b'.repeat(24), noindex: true, keywords: ['x'] }], { id: 'u' });
    expect(writes[0].updateOne.filter.type).toBe('custom');
    expect(writes[0].updateOne.update.$set['seo.keywords']).toBeUndefined();
  });

  it('refuses ids that belong to no page of this store', async () => {
    const { service } = make(0);
    await expect(service.save('S1', [{ type: 'collection', id: 'c'.repeat(24), noindex: true }], { id: 'u' })).rejects.toThrow('None of these pages');
  });
});
