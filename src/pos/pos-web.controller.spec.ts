/* eslint-disable prettier/prettier */
import 'reflect-metadata';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { BadRequestException, ForbiddenException, RequestMethod } from '@nestjs/common';
import { PosWebController } from './pos-web.controller';
import { PosPlanGuard } from './guards/pos-plan.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { REQUIRE_PERMISSION_KEY } from '../auth/decorators/require-permission.decorator';
import { STAFF_PERMISSIONS } from '../staff/schemas/staff-member.schema';

const routes = () => Object.getOwnPropertyNames(PosWebController.prototype)
  .filter((n) => n !== 'constructor' && Reflect.getMetadata(PATH_METADATA, (PosWebController.prototype as any)[n]) !== undefined)
  .map((n) => {
    const fn = (PosWebController.prototype as any)[n];
    return { key: `${RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn)]} ${Reflect.getMetadata(PATH_METADATA, fn)}`, perms: Reflect.getMetadata(REQUIRE_PERMISSION_KEY, fn) as string[] | undefined };
  });

describe('web POS back office — every route is plan-gated and permission-gated', () => {
  it('the controller runs the plan guard and the permission guard on every route', () => {
    const guards: any[] = Reflect.getMetadata(GUARDS_METADATA, PosWebController) ?? [];
    expect(guards).toContain(PosPlanGuard);
    expect(guards).toContain(PermissionsGuard);
  });

  it('is addressed per store (api/pos-web/:storeId) so a staff caller is pinned to their own store', () => {
    expect(Reflect.getMetadata(PATH_METADATA, PosWebController)).toBe('api/pos-web/:storeId');
  });

  it('every route names exactly one pos.* permission that exists', () => {
    const rs = routes();
    expect(rs.length).toBeGreaterThan(30);
    for (const r of rs) {
      expect({ route: r.key, ok: !!r.perms && r.perms.length === 1 && r.perms[0].startsWith('pos.') && (STAFF_PERMISSIONS as readonly string[]).includes(r.perms[0]) }).toEqual({ route: r.key, ok: true });
    }
  });

  it('reading is pos.view; refunds, cash, team, devices and settings each need their own key', () => {
    const by = new Map(routes().map((r) => [r.key, r.perms?.[0]]));
    expect(by.get('GET sales')).toBe('pos.view');
    expect(by.get('POST sales/:saleId/refund')).toBe('pos.refund');
    expect(by.get('POST sales/:saleId/void')).toBe('pos.refund');
    expect(by.get('POST sessions/:sessionId/cash-adjustment')).toBe('pos.cash.manage');
    expect(by.get('POST sessions/:sessionId/force-close')).toBe('pos.cash.manage');
    expect(by.get('POST employees')).toBe('pos.team.manage');
    expect(by.get('POST employees/:employeeId/reset-pin')).toBe('pos.team.manage');
    expect(by.get('POST devices/:deviceId/revoke')).toBe('pos.devices.manage');
    expect(by.get('PATCH settings')).toBe('pos.settings.manage');
    expect(by.get('GET reports/daily')).toBe('pos.reports.view');
    expect(by.get('GET audit-logs')).toBe('pos.reports.view');
  });

  it('it cannot ring up a sale: the till stays in the app', () => {
    const keys = routes().map((r) => r.key);
    expect(keys).not.toContain('POST sales');
    expect(keys).not.toContain('POST sessions/open');
    expect(keys).not.toContain('POST pin-login');
  });
});

/** A guard over hand-made models: one active subscription on a plan with exactly these limits. */
function guardFor(limits: any) {
  const sub = { storeId: 's1', status: 'active', platformPlanId: 'p1', isDelete: false };
  const db: any = {
    repositories: {
      sellerPlatformSubscriptionModel: { findOne: () => ({ lean: async () => sub }) },
      platformPlanModel: { findById: () => ({ lean: async () => ({ _id: 'p1', name: 'Test', limits }) }), findOne: () => ({ lean: async () => null }) },
    },
  };
  return new PosPlanGuard(db);
}
const ctx = (storeId: string): any => ({ switchToHttp: () => ({ getRequest: () => ({ params: { storeId } }) }) });
const STORE = 'a'.repeat(24);

describe('PosPlanGuard', () => {
  const base = { maxProducts: 25, maxStaffAccounts: 1, maxPosLocations: 1, transactionFeeRate: 0.02 };

  it('lets a store through when its plan includes POS', async () => {
    expect(await guardFor({ ...base, posAllowed: true }).canActivate(ctx(STORE))).toBe(true);
  });

  it('refuses a store whose plan has no POS (Basic), with the code the apps switch on', async () => {
    await expect(guardFor({ ...base, posAllowed: false }).canActivate(ctx(STORE))).rejects.toBeInstanceOf(ForbiddenException);
    try { await guardFor({ ...base, posAllowed: false }).canActivate(ctx(STORE)); } catch (e: any) { expect(e.getResponse().code).toBe('POS_PLAN_REQUIRED'); }
  });

  it('refuses a request without a valid store id', async () => {
    await expect(guardFor({ ...base, posAllowed: true }).canActivate(ctx('nope'))).rejects.toBeInstanceOf(BadRequestException);
  });
});

// ── the second half: cash, attendance, customers, catalog settings, permission matrix ──────────────────────────────────────────
import { PosWebOpsController } from './pos-web-ops.controller';
import { asOwner, ownerOnly } from './pos-web-actor.util';

const opsRoutes = () => Object.getOwnPropertyNames(PosWebOpsController.prototype)
  .filter((n) => n !== 'constructor' && Reflect.getMetadata(PATH_METADATA, (PosWebOpsController.prototype as any)[n]) !== undefined)
  .map((n) => {
    const fn = (PosWebOpsController.prototype as any)[n];
    return { key: `${RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn)]} ${Reflect.getMetadata(PATH_METADATA, fn)}`, perms: Reflect.getMetadata(REQUIRE_PERMISSION_KEY, fn) as string[] | undefined };
  });

describe('web POS back office, part 2 — plan-gated, store-pinned, one pos.* key per route', () => {
  it('runs the plan guard and the permission guard, per store', () => {
    const guards: any[] = Reflect.getMetadata(GUARDS_METADATA, PosWebOpsController) ?? [];
    expect(guards).toContain(PosPlanGuard);
    expect(guards).toContain(PermissionsGuard);
    expect(Reflect.getMetadata(PATH_METADATA, PosWebOpsController)).toBe('api/pos-web/:storeId');
  });

  it('every route names exactly one pos.* permission that exists', () => {
    const rs = opsRoutes();
    expect(rs.length).toBeGreaterThan(30);
    for (const r of rs) {
      expect({ route: r.key, ok: !!r.perms && r.perms.length === 1 && r.perms[0].startsWith('pos.') && (STAFF_PERMISSIONS as readonly string[]).includes(r.perms[0]) }).toEqual({ route: r.key, ok: true });
    }
  });

  it('money and settings need the stronger keys; plain reading needs less', () => {
    const by = new Map(opsRoutes().map((r) => [r.key, r.perms?.[0]]));
    expect(by.get('POST cash/expenses/:id/decision')).toBe('pos.cash.manage');
    expect(by.get('GET cash/daybook')).toBe('pos.reports.view');
    expect(by.get('POST customers/:id/credit-adjust')).toBe('pos.refund');
    expect(by.get('POST team/corrections')).toBe('pos.team.manage');
    expect(by.get('PUT permissions')).toBe('pos.settings.manage');
    expect(by.get('PUT approval-limits')).toBe('pos.settings.manage');
    expect(by.get('GET customers')).toBe('pos.view');
  });

  it('a static path is declared before the parameterised one that would swallow it', () => {
    const keys = opsRoutes().map((r) => r.key);
    expect(keys.indexOf('POST catalog/price-books/customers/:customerId')).toBeLessThan(keys.indexOf('PATCH catalog/price-books/:id'));
  });
});

describe('asOwner / ownerOnly', () => {
  const staffReq: any = { headers: { 'x-a': '1' }, ip: '1.2.3.4', user: { role: 'staff', userId: 'staff1', sellerId: 'seller1', storeId: 'st1', posDevice: { id: 'x' } } };

  it('gives the till services the owning seller as the caller, and keeps the rest of the request', () => {
    const p: any = asOwner(staffReq);
    expect(p.user.role).toBe('seller');
    expect(p.user.userId).toBe('seller1');
    expect(p.user.posDevice).toBe(undefined);
    expect(p.headers['x-a']).toBe('1');
    expect(p.ip).toBe('1.2.3.4');
  });

  it('never changes the original request (the audit log still names the staff member)', () => {
    asOwner(staffReq);
    expect(staffReq.user.role).toBe('staff');
    expect(staffReq.user.userId).toBe('staff1');
  });

  it('a seller passes the owner-only check, a staff member does not', () => {
    expect(() => ownerOnly({ user: { role: 'seller' } })).not.toThrow();
    expect(() => ownerOnly(staffReq)).toThrow();
  });
});
