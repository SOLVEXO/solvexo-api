/* eslint-disable prettier/prettier */
// A seller's login is "the owner" only of their own stores (any other seller could once sell gift cards, change till settings and redirect sales e-mails).
import { ForbiddenException } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/guards/jwt-auth.guard';
import { PosAuthGuard } from './guards/pos-auth.guard';
import { PosAuthorizer } from './pos-authorizer.service';

const MINE = '6500000000000000000000a1';
const THEIRS = '6500000000000000000000b2';
const ME = 'seller-me';

const storeModel = {
  findOne: (q: any) => {
    const row = q._id === MINE && q.sellerId === ME ? { _id: MINE } : null;
    return { select: () => ({ lean: () => Promise.resolve(row) }) };
  },
};
const db: any = { repositories: { storeModel } };

const context = (req: any): any => ({ switchToHttp: () => ({ getRequest: () => req }), getHandler: () => null, getClass: () => null });
const request = (user: any, parts: { params?: any; query?: any; body?: any }): any => ({ headers: {}, params: {}, query: {}, body: {}, ...parts, user });

describe('PosAuthGuard: a seller reaches only their own store', () => {
  let jwt: jest.SpyInstance;
  beforeAll(() => { jwt = jest.spyOn(JwtAuthGuard.prototype, 'canActivate').mockResolvedValue(true); });
  afterAll(() => jwt.mockRestore());
  const guard = new PosAuthGuard({} as any, db, {} as any);
  const seller = { userId: ME, role: 'seller' };

  it('allows the seller on their own store', async () => {
    await expect(guard.canActivate(context(request(seller, { params: { storeId: MINE } })))).resolves.toBe(true);
  });

  it.each([
    ['path', { params: { storeId: THEIRS } }],
    ['query', { query: { storeId: THEIRS } }],
    ['body', { body: { storeId: THEIRS } }],
    ['own path + another store in the body', { params: { storeId: MINE }, body: { storeId: THEIRS } }],
    ['repeated query values', { query: { storeId: [MINE, THEIRS] } }],
    ['an operator object', { body: { storeId: { $ne: null } } }],
  ])("refuses another seller's store (%s)", async (_name, parts) => {
    await expect(guard.canActivate(context(request(seller, parts)))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('leaves staff to the permissions guard', async () => {
    await expect(guard.canActivate(context(request({ userId: 'x', role: 'staff' }, { params: { storeId: THEIRS } })))).resolves.toBe(true);
  });
});

describe('PosAuthorizer.roleOf', () => {
  const pos: any = {
    verifyStoreOwnership: jest.fn(async (storeId: string, sellerId: string) => {
      if (storeId !== MINE || sellerId !== ME) throw new ForbiddenException('Store not found or unauthorized');
    }),
    verifyEmployeeToken: jest.fn(async () => ({ role: 'cashier', employeeId: 'e1' })),
  };
  const auth = new PosAuthorizer(db, pos);

  it('is "owner" on the seller\'s own store', async () => {
    await expect(auth.roleOf({ user: { role: 'seller', userId: ME } }, MINE)).resolves.toEqual({ role: 'owner', employeeId: null });
  });

  it("is refused on another seller's store", async () => {
    await expect(auth.roleOf({ user: { role: 'seller', userId: ME } }, THEIRS)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('keeps the PIN role for a registered device', async () => {
    await expect(auth.roleOf({ user: { role: 'seller', userId: ME, posDevice: { storeId: MINE } } }, MINE, 't')).resolves.toEqual({ role: 'cashier', employeeId: 'e1' });
  });

  it('gives no POS role to a web staff login', async () => {
    await expect(auth.roleOf({ user: { role: 'staff', userId: 's' } }, MINE)).resolves.toEqual({ role: null, employeeId: null });
  });
});
