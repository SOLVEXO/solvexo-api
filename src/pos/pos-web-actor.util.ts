/* eslint-disable prettier/prettier */
import { ForbiddenException } from '@nestjs/common';
import { actingSellerId } from '../common/acting-seller-id.util';

/**
 * The till services (cash, team, customers, catalog, permissions…) decide "who is asking" from the request: a non-device JWT whose role is `seller` is the
 * OWNER, and ownership checks read `req.user.userId`. A dashboard STAFF login is neither, so the web back office hands those services a thin copy of the
 * request in which the caller is the owning seller. It is only used AFTER the route's guards passed (login, plan has POS, the staff member's `pos.*`
 * permission, store pinned), so a staff member can do exactly what their role's `pos.*` keys allow and nothing else; the real person is still the one the
 * store audit log names (`AuditStoreWrites` records the original request's user).
 * `Object.create(req)` keeps every other property of the request (headers, ip, params) readable.
 */
export function asOwner<T extends { user?: any }>(req: T): T {
  const proxy: any = Object.create(req);
  proxy.user = { ...req.user, role: 'seller', userId: actingSellerId(req.user), posDevice: undefined, actingUserId: req.user?.userId, actingRole: req.user?.role };
  return proxy;
}

/** Settings that only the store OWNER may change, never staff, whatever `pos.*` keys the role has (who may do what in the till, approval limits). */
export function ownerOnly(req: { user?: { role?: string } }): void {
  if (req.user?.role === 'staff') throw new ForbiddenException({ statusCode: 403, code: 'OWNER_ONLY', message: 'Only the store owner can change this.' });
}
