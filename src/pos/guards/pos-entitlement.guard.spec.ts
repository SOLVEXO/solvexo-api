/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PosEntitlementGuard, POS_PLAN_REQUIRED, POS_STORE_DISABLED } from './pos-entitlement.guard';

const OID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const lean = (v: any) => ({ select: () => ({ lean: () => Promise.resolve(v) }), sort: () => ({ select: () => ({ lean: () => Promise.resolve(v) }) }) });

function ctx(req: any) {
  return { switchToHttp: () => ({ getRequest: () => req }) } as any;
}
function guardWith(repos: any) {
  return new PosEntitlementGuard({ repositories: repos } as any);
}
/** POS is part of the store's platform plan (`posAllowed`): the plan repos EntitlementsService reads. */
const planRepos = (sub: any, plan: any) => ({
  sellerPlatformSubscriptionModel: { findOne: jest.fn().mockReturnValue({ lean: () => Promise.resolve(sub) }) },
  platformPlanModel: {
    findById: jest.fn().mockReturnValue({ lean: () => Promise.resolve(plan) }),
    findOne: jest.fn().mockReturnValue({ lean: () => Promise.resolve(null) }), // no free plan configured
  },
});
const GROW = { _id: 'grow', limits: { posAllowed: true } };
const BASIC = { _id: 'basic', limits: { posAllowed: false } };
const withPlan = () => planRepos({ status: 'active', platformPlanId: 'grow' }, GROW);
const basicPlan = () => planRepos({ status: 'active', platformPlanId: 'basic' }, BASIC);

describe('PosEntitlementGuard', () => {
  const ORIGINAL = process.env.POS_ENTITLEMENT_ENFORCED;
  beforeEach(() => { process.env.POS_ENTITLEMENT_ENFORCED = 'true'; });
  afterAll(() => { if (ORIGINAL === undefined) delete process.env.POS_ENTITLEMENT_ENFORCED; else process.env.POS_ENTITLEMENT_ENFORCED = ORIGINAL; });

  const baseRepos = (over: any = {}) => ({
    storeModel: { findOne: jest.fn().mockReturnValue(lean({ status: 'active' })) },
    ...withPlan(),
    registerSessionModel: { findById: jest.fn().mockReturnValue(lean({ storeId: OID })) },
    saleModel: { findById: jest.fn().mockReturnValue(lean({ storeId: OID })) },
    ...over,
  });

  it('finds the store of a POST sales/batch body ({ sales: [{ sale: { storeId } }] }) instead of answering 400 "storeId is required"', async () => {
    const req = { method: 'POST', params: {}, query: {}, body: { sales: [{ sale: { storeId: OID } }] } };
    await expect(guardWith(baseRepos()).canActivate(ctx(req))).resolves.toBe(true);
    const blocked = { ...req, body: { sales: [{ sale: { storeId: OID } }] } };
    await expect(guardWith(baseRepos(basicPlan())).canActivate(ctx(blocked))).rejects.toBeInstanceOf(ForbiddenException); // judged against that store's plan
  });

  it('allows a store with an active plan (store id from the URL)', async () => {
    await expect(guardWith(baseRepos()).canActivate(ctx({ params: { storeId: OID } }))).resolves.toBe(true);
  });

  it('resolves the store from body, query, session id and sale id', async () => {
    const g = guardWith(baseRepos());
    await expect(g.canActivate(ctx({ params: {}, body: { storeId: OID } }))).resolves.toBe(true);
    await expect(g.canActivate(ctx({ params: {}, query: { storeId: OID } }))).resolves.toBe(true);
    await expect(g.canActivate(ctx({ params: { sessionId: OID } }))).resolves.toBe(true);
    await expect(g.canActivate(ctx({ params: { saleId: OID } }))).resolves.toBe(true);
  });

  it('blocks with POS_PLAN_REQUIRED when the store has no plan at all', async () => {
    const g = guardWith(baseRepos(planRepos(null, null)));
    await expect(g.canActivate(ctx({ params: { storeId: OID } }))).rejects.toMatchObject({ response: { code: POS_PLAN_REQUIRED } });
  });

  it('blocks with POS_PLAN_REQUIRED on a plan without POS (Basic)', async () => {
    const g = guardWith(baseRepos(basicPlan()));
    await expect(g.canActivate(ctx({ params: { storeId: OID } }))).rejects.toMatchObject({ response: { code: POS_PLAN_REQUIRED } });
  });

  it('blocks when the platform subscription was canceled', async () => {
    const g = guardWith(baseRepos(planRepos({ status: 'canceled', platformPlanId: 'grow' }, GROW)));
    await expect(g.canActivate(ctx({ params: { storeId: OID } }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows a store on its free trial (POS is open while trialing)', async () => {
    const g = guardWith(baseRepos(planRepos({ status: 'trialing', platformPlanId: null }, null)));
    await expect(g.canActivate(ctx({ params: { storeId: OID } }))).resolves.toBe(true);
  });

  it.each(['suspended', 'rejected'])('blocks a %s store even with an active plan', async (status) => {
    const g = guardWith(baseRepos({ storeModel: { findOne: jest.fn().mockReturnValue(lean({ status })) } }));
    await expect(g.canActivate(ctx({ params: { storeId: OID } }))).rejects.toMatchObject({ response: { code: POS_STORE_DISABLED } });
  });

  it('lets a pending (KYC under review) store trade if it has a plan', async () => {
    const g = guardWith(baseRepos({ storeModel: { findOne: jest.fn().mockReturnValue(lean({ status: 'pending' })) } }));
    await expect(g.canActivate(ctx({ params: { storeId: OID } }))).resolves.toBe(true);
  });

  it('blocks a store that does not exist', async () => {
    const g = guardWith(baseRepos({ storeModel: { findOne: jest.fn().mockReturnValue(lean(null)) } }));
    await expect(g.canActivate(ctx({ params: { storeId: OID } }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('FAILS CLOSED when no store can be resolved (unlike the old billing guard)', async () => {
    await expect(guardWith(baseRepos()).canActivate(ctx({ params: {} }))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('fails closed when the session/sale id points at nothing', async () => {
    const g = guardWith(baseRepos({ registerSessionModel: { findById: jest.fn().mockReturnValue(lean(null)) } }));
    await expect(g.canActivate(ctx({ params: { sessionId: OID } }))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a non-ObjectId store id instead of letting it reach a query', async () => {
    await expect(guardWith(baseRepos()).canActivate(ctx({ params: { storeId: '{"$ne":null}' } }))).rejects.toBeInstanceOf(BadRequestException);
  });

  describe('rollout flag POS_ENTITLEMENT_ENFORCED', () => {
    const noPlan = () => baseRepos(basicPlan());

    it.each([undefined, 'false', '1', 'TRUE', ''])('report-only (flag=%p): logs the would-be block and ALLOWS the request', async (flag) => {
      if (flag === undefined) delete process.env.POS_ENTITLEMENT_ENFORCED; else process.env.POS_ENTITLEMENT_ENFORCED = flag;
      const g = guardWith(noPlan());
      const warn = jest.spyOn((g as any).logger, 'warn').mockImplementation(() => undefined);
      await expect(g.canActivate(ctx({ params: { storeId: OID }, method: 'POST', route: { path: '/api/pos/sales' } }))).resolves.toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain(OID);
      expect(warn.mock.calls[0][0]).toContain('/api/pos/sales');
    });

    it('report-only also allows a suspended store, still logging it', async () => {
      process.env.POS_ENTITLEMENT_ENFORCED = 'false';
      const g = guardWith(baseRepos({ storeModel: { findOne: jest.fn().mockReturnValue(lean({ status: 'suspended' })) } }));
      const warn = jest.spyOn((g as any).logger, 'warn').mockImplementation(() => undefined);
      await expect(g.canActivate(ctx({ params: { storeId: OID } }))).resolves.toBe(true);
      expect(warn).toHaveBeenCalled();
    });

    it('does not log when the store is entitled', async () => {
      process.env.POS_ENTITLEMENT_ENFORCED = 'false';
      const g = guardWith(baseRepos());
      const warn = jest.spyOn((g as any).logger, 'warn').mockImplementation(() => undefined);
      await g.canActivate(ctx({ params: { storeId: OID } }));
      expect(warn).not.toHaveBeenCalled();
    });

    it('report-only never waves through a missing store or an unresolvable request (auth is not a rollout question)', async () => {
      process.env.POS_ENTITLEMENT_ENFORCED = 'false';
      const missing = guardWith(baseRepos({ storeModel: { findOne: jest.fn().mockReturnValue(lean(null)) } }));
      await expect(missing.canActivate(ctx({ params: { storeId: OID } }))).rejects.toBeInstanceOf(ForbiddenException);
      await expect(guardWith(baseRepos()).canActivate(ctx({ params: {} }))).rejects.toBeInstanceOf(BadRequestException);
    });

    it('exactly "true" enforces', async () => {
      process.env.POS_ENTITLEMENT_ENFORCED = 'true';
      await expect(guardWith(noPlan()).canActivate(ctx({ params: { storeId: OID } }))).rejects.toMatchObject({ response: { code: POS_PLAN_REQUIRED } });
    });
  });
});
