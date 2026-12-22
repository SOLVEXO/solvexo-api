import { hiddenCategoryIds, isCategoryPubliclyVisible } from './category-visibility.util';

type Row = { _id: string; parentId?: string | null; status?: string; isDelete?: boolean; storeId?: string | null };

function model(rows: Row[]) {
  return {
    findById: (id: string) => ({ select: () => ({ lean: async () => rows.find((r) => r._id === id) ?? null }) }),
    find: (filter: any) => ({ select: () => ({ lean: async () => rows.filter((r) => filter.storeId === undefined || r.storeId === filter.storeId) }) }),
  } as any;
}

const tree: Row[] = [
  { _id: 'root', parentId: null, status: 'active', storeId: 's1' },
  { _id: 'child', parentId: 'root', status: 'active', storeId: 's1' },
  { _id: 'grand', parentId: 'child', status: 'active', storeId: 's1' },
  { _id: 'hiddenRoot', parentId: null, status: 'inactive', storeId: 's1' },
  { _id: 'underHidden', parentId: 'hiddenRoot', status: 'active', storeId: 's1' },
  { _id: 'deepUnderHidden', parentId: 'underHidden', status: 'active', storeId: 's1' },
  { _id: 'deletedRoot', parentId: null, status: 'active', isDelete: true, storeId: 's1' },
  { _id: 'underDeleted', parentId: 'deletedRoot', status: 'active', storeId: 's1' },
  { _id: 'orphan', parentId: 'gone', status: 'active', storeId: 's1' },
  { _id: 'loopA', parentId: 'loopB', status: 'active', storeId: 's1' },
  { _id: 'loopB', parentId: 'loopA', status: 'active', storeId: 's1' },
];

describe('a category is public only when its whole parent chain is', () => {
  it('shows active categories with active parents', async () => {
    for (const id of ['root', 'child', 'grand']) expect(await isCategoryPubliclyVisible(model(tree), tree.find((r) => r._id === id)!)).toBe(true);
  });
  it('hides a category that is hidden itself, or under a hidden / deleted parent at any depth', async () => {
    for (const id of ['hiddenRoot', 'underHidden', 'deepUnderHidden', 'deletedRoot', 'underDeleted']) {
      expect(await isCategoryPubliclyVisible(model(tree), tree.find((r) => r._id === id)!)).toBe(false);
    }
  });
  it('a parent loop counts as hidden and never spins forever', async () => {
    expect(await isCategoryPubliclyVisible(model(tree), tree.find((r) => r._id === 'loopA')!)).toBe(false);
  });
});

describe('hiddenCategoryIds (for sitemaps)', () => {
  it('lists every category hidden by itself or an ancestor, and nothing else', async () => {
    const hidden = await hiddenCategoryIds(model(tree), { storeId: 's1' });
    expect([...hidden].sort()).toEqual(['deepUnderHidden', 'deletedRoot', 'hiddenRoot', 'loopA', 'loopB', 'underDeleted', 'underHidden'].sort());
  });
  it('a parent outside the scope is not a reason to hide a category', async () => {
    const hidden = await hiddenCategoryIds(model(tree), { storeId: 's1' });
    expect(hidden.has('orphan')).toBe(false);
  });
});
