import { fileInScope, scopeForOrderLines, unionScopes, variantFileScope } from './digital-file-scope.util';

/** A variant model with fixed rows by id. */
const variants = (rows: Record<string, any>) => ({
  findOne: (f: any) => ({ select: () => ({ lean: async () => rows[f._id] ?? null }) }),
});

describe('digital file scope', () => {
  it('a variant with no assigned files, or no variant at all, gets every file', async () => {
    const m = variants({ a: { digitalFileIndexes: [] }, b: {} });
    expect(await variantFileScope(m, 'a')).toBeNull();
    expect(await variantFileScope(m, 'b')).toBeNull();
    expect(await variantFileScope(m, 'missing')).toBeNull();
    expect(await variantFileScope(m, null)).toBeNull();
  });

  it('a variant with assigned files gets only those', async () => {
    const m = variants({ basic: { digitalFileIndexes: [0, 1] } });
    expect(await variantFileScope(m, 'basic')).toEqual([0, 1]);
  });

  it('several purchases of one product add up; one "all files" purchase wins', () => {
    expect(unionScopes([[0], [2, 0]])).toEqual([0, 2]);
    expect(unionScopes([[0], null])).toBeNull();
    expect(unionScopes([])).toBeNull();
  });

  it('fileInScope allows everything for null and only listed indexes otherwise', () => {
    expect(fileInScope(null, 7)).toBe(true);
    expect(fileInScope([0, 1], 1)).toBe(true);
    expect(fileInScope([0, 1], 2)).toBe(false);
  });

  it('an order with a Basic and a Pro line of the same product gets Basic + Pro files', async () => {
    const m = variants({ basic: { digitalFileIndexes: [0] }, pro: { digitalFileIndexes: [0, 1, 2] } });
    expect(await scopeForOrderLines(m, [{ variantId: 'basic' }, { variantId: 'pro' }])).toEqual([0, 1, 2]);
    expect(await scopeForOrderLines(m, [{ variantId: 'basic' }])).toEqual([0]);
  });
});
