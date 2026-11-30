import { resolveCustomerId } from './customer-identity-resolve.util';

type U = { _id: string; storeId: string; email?: string; contactEmail?: string; isGuest?: boolean; isDelete?: boolean; createdAt?: number };

function repos(users: U[], merged: Record<string, string> = {}) {
  const chain = (rows: U[]) => ({ select: () => ({ lean: async () => rows[0] ?? null }), sort: () => chain([...rows].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))) });
  return {
    userModel: {
      findById: (id: string) => chain(users.filter((u) => u._id === id)),
      findOne: (q: any) => chain(users.filter((u) =>
        u.storeId === q.storeId
        && (q.email === undefined || u.email === q.email)
        && (q.contactEmail === undefined || u.contactEmail === q.contactEmail)
        && (q.isGuest === true ? u.isGuest === true : q.isGuest === undefined || u.isGuest !== true))),
    },
    storeCustomerMetaModel: {
      findOne: (q: any) => ({ select: () => ({ lean: async () => (merged[q.userId] ? { mergedInto: merged[q.userId] } : null) }) }),
    },
  };
}

describe('resolveCustomerId', () => {
  it('a real account is its own customer', async () => {
    expect(await resolveCustomerId(repos([{ _id: 'a', storeId: 's', email: 'a@x.com' }]), 'a')).toBe('a');
  });
  it('a guest with the email of an account in the store is that account', async () => {
    const r = repos([{ _id: 'acc', storeId: 's', email: 'p@x.com' }, { _id: 'g', storeId: 's', isGuest: true, contactEmail: 'p@x.com' }]);
    expect(await resolveCustomerId(r, 'g')).toBe('acc');
  });
  it('repeat guest purchases by one email collapse into the first guest row', async () => {
    const r = repos([
      { _id: 'g1', storeId: 's', isGuest: true, contactEmail: 'p@x.com', createdAt: 1 },
      { _id: 'g2', storeId: 's', isGuest: true, contactEmail: 'p@x.com', createdAt: 2 },
    ]);
    expect(await resolveCustomerId(r, 'g2')).toBe('g1');
  });
  it('a profile that was merged into another one resolves to the one it was merged into (also through a chain)', async () => {
    const users: U[] = [{ _id: 'old', storeId: 's', email: 'o@x.com' }, { _id: 'mid', storeId: 's', email: 'm@x.com' }, { _id: 'top', storeId: 's', email: 't@x.com' }];
    expect(await resolveCustomerId(repos(users, { old: 'top' }), 'old')).toBe('top');
    expect(await resolveCustomerId(repos(users, { old: 'mid', mid: 'top' }), 'old')).toBe('top');
  });
  it('a guest whose account was merged away follows the merge too, and a loop cannot hang it', async () => {
    const r = repos([{ _id: 'acc', storeId: 's', email: 'p@x.com' }, { _id: 'g', storeId: 's', isGuest: true, contactEmail: 'p@x.com' }], { acc: 'top' });
    expect(await resolveCustomerId(r, 'g')).toBe('top');
    const loop = repos([{ _id: 'a', storeId: 's', email: 'a@x.com' }], { a: 'b', b: 'a' });
    expect(['a', 'b']).toContain(await resolveCustomerId(loop, 'a'));
  });
  it('never fails an order: a broken lookup returns the user id', async () => {
    const broken: any = { userModel: { findById: () => { throw new Error('db down'); } } };
    expect(await resolveCustomerId(broken, 'x')).toBe('x');
  });
});
