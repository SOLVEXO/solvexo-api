import { NotFoundException } from '@nestjs/common';
import { CategoriesService } from './categories.service';

const A = '64b7f0f2a1b2c3d4e5f60701'; // hidden parent
const B = '64b7f0f2a1b2c3d4e5f60702'; // active child of the hidden parent
const C = '64b7f0f2a1b2c3d4e5f60703'; // active root
const D = '64b7f0f2a1b2c3d4e5f60704'; // active child of C

const rows: any[] = [
  { _id: A, parentId: null, status: 'inactive', isDelete: false, name: 'Hidden' },
  { _id: B, parentId: A, status: 'active', isDelete: false, name: 'Under hidden' },
  { _id: C, parentId: null, status: 'active', isDelete: false, name: 'Root' },
  { _id: D, parentId: C, status: 'active', isDelete: false, name: 'Under root' },
];
const doc = (r: any) => ({ ...r, toObject: () => ({ ...r }) });

function service() {
  const categoryModel: any = {
    findOne: async (f: any) => { const r = rows.find((x) => x._id === f._id && x.status === f.status && x.isDelete === f.isDelete); return r ? doc(r) : null; },
    findById: (id: string) => ({ select: () => ({ lean: async () => rows.find((x) => x._id === id) ?? null }) }),
    find: (f: any) => {
      let out = rows.filter((x) => (f.parentId === undefined || (f.parentId?.$in ? f.parentId.$in.includes(x.parentId) : x.parentId === f.parentId)) && (!f.status || f.status === x.status || (f.status.$in ?? []).includes(x.status)));
      const q: any = { sort: () => q, lean: async () => out.map((r) => ({ ...r })), then: (res: any) => Promise.resolve(out.map(doc)).then(res) };
      return q;
    },
    findByIdAndUpdate: async () => null,
  };
  const productModel: any = { aggregate: async () => [{ main: [], sub: [] }] };
  return new CategoriesService({ repositories: { categoryModel, productModel } } as any);
}

describe('public category lookups hide a category under a hidden parent', () => {
  it('category/:id (with children) is a 404 for the child of a hidden parent', async () => {
    await expect(service().getCategoryWithChildren(B)).rejects.toBeInstanceOf(NotFoundException);
  });
  it('category/:id works for a normal category and its child', async () => {
    const r = await service().getCategoryWithChildren(C);
    expect(r.data.category._id).toBe(C);
  });
  it('the category tree by id is a 404 for the child of a hidden parent, fine for a normal one', async () => {
    await expect(service().getCategoryTreeNested(B)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service().getCategoryTreeNested(D)).resolves.toBeTruthy();
  });
});
