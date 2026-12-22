import { BadRequestException } from '@nestjs/common';
import { SeoContentService, unknownTemplateTokens } from './seo-content.service';

const CAT = '64b7f0f2a1b2c3d4e5f60701';

function setup(products: any[]) {
  const written: any[] = [];
  const invalidated: string[] = [];
  const productModel: any = {
    find: () => ({ select: () => ({ lean: async () => products }) }),
    bulkWrite: async (ops: any[]) => { written.push(...ops); },
  };
  const db: any = { repositories: { productModel, storeModel: { findById: () => ({ select: () => ({ lean: async () => ({ name: 'Acme' }) }) }) } } };
  const logs: any[] = [];
  const svc = new SeoContentService(db, { log: async (l: any) => { logs.push(l); } } as any, { invalidate: async (_t: string, id: string) => { invalidated.push(id); } } as any);
  return { svc, written, invalidated, logs };
}
const actor = { id: 'u1', role: 'seller' };
const P = (id: string, name: string, seo: any = {}) => ({ _id: id, name, vendor: 'Nike', seo });

describe('bulk SEO template never overwrites what the seller wrote (unless asked)', () => {
  it('fills only empty fields by default and counts the rest as skipped', async () => {
    const { svc, written } = setup([P('1', 'Mug'), P('2', 'Cup', { metaTitle: 'My own title' }), P('3', 'Pan', { metaTitle: 'Kept', metaDescription: 'Kept too' })]);
    const r = await svc.bulkApplyProductTemplate('s1', { titleTemplate: '{{productName}} | {{storeName}}', descriptionTemplate: 'Buy {{productName}}' }, actor);
    expect(r).toMatchObject({ updated: 2, skipped: 1, total: 3, overwrite: false });
    const byId = Object.fromEntries(written.map((o) => [String(o.updateOne.filter._id), o.updateOne.update.$set]));
    expect(byId['1']).toMatchObject({ 'seo.metaTitle': 'Mug | Acme', 'seo.metaDescription': 'Buy Mug' });
    // the written title is untouched, only the missing description is filled
    expect(byId['2']['seo.metaTitle']).toBe(undefined);
    expect(byId['2']['seo.metaDescription']).toBe('Buy Cup');
    expect(byId['3']).toBe(undefined);
  });

  it('replaces written text only with overwrite (or the older onlyMissing:false)', async () => {
    const a = setup([P('2', 'Cup', { metaTitle: 'My own title' })]);
    await a.svc.bulkApplyProductTemplate('s1', { titleTemplate: '{{productName}}', overwrite: true }, actor);
    expect(a.written[0].updateOne.update.$set['seo.metaTitle']).toBe('Cup');
    const b = setup([P('2', 'Cup', { metaTitle: 'My own title' })]);
    await b.svc.bulkApplyProductTemplate('s1', { titleTemplate: '{{productName}}', onlyMissing: false }, actor);
    expect(b.written).toHaveLength(1);
  });

  it('a dry run saves nothing, logs nothing and shows before / after', async () => {
    const { svc, written, logs, invalidated } = setup([P('1', 'Mug'), P('2', 'Cup', { metaTitle: 'Mine' })]);
    const r = await svc.bulkApplyProductTemplate('s1', { titleTemplate: '{{productName}} - {{vendor}}', dryRun: true }, actor);
    expect(r).toMatchObject({ dryRun: true, updated: 0, willChange: 1, skipped: 1 });
    expect(r.sample[0]).toMatchObject({ name: 'Mug', titleBefore: '', titleAfter: 'Mug - Nike' });
    expect(written).toHaveLength(0);
    expect(logs).toHaveLength(0);
    expect(invalidated).toHaveLength(0);
  });

  it('a real run clears the cache of every changed product and writes one activity row', async () => {
    const { svc, logs, invalidated } = setup([P('1', 'Mug'), P('2', 'Cup')]);
    await svc.bulkApplyProductTemplate('s1', { titleTemplate: '{{productName}}' }, actor);
    expect(invalidated.sort()).toEqual(['1', '2']);
    expect(logs).toHaveLength(1);
    expect(logs[0].metadata).toMatchObject({ updated: 2, overwrite: false });
  });

  it('refuses an empty template, a misspelled placeholder and a bad category', async () => {
    const { svc } = setup([P('1', 'Mug')]);
    await expect(svc.bulkApplyProductTemplate('s1', {}, actor)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.bulkApplyProductTemplate('s1', { titleTemplate: '{{productNam}}' }, actor)).rejects.toThrow(/productNam/);
    await expect(svc.bulkApplyProductTemplate('s1', { titleTemplate: '{{productName}}', categoryId: 'not-an-id' }, actor)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.bulkApplyProductTemplate('s1', { titleTemplate: '{{productName}}', categoryId: CAT }, actor)).resolves.toBeTruthy();
  });

  it('an empty result (e.g. only a missing vendor) never blanks a field', async () => {
    const { svc, written } = setup([{ _id: '1', name: 'Mug', seo: {} }]);
    const r = await svc.bulkApplyProductTemplate('s1', { titleTemplate: '{{vendor}}' }, actor);
    expect(r.willChange).toBe(0);
    expect(written).toHaveLength(0);
  });

  it('lists unknown placeholders', () => {
    expect(unknownTemplateTokens('{{productName}} {{foo}} {{foo}} {{bar}}')).toEqual(['foo', 'bar']);
  });
});
