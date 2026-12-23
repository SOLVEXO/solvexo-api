/* eslint-disable prettier/prettier */
import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '@/database/databaseservice';
import { parseOffline } from '../pos-offline.util';
import { EntitlementsService } from '../../platform-plans/entitlements.service';

/** Does the store's platform plan include POS (`posAllowed`)? The ONE place POS access is decided; `EntitlementsService` needs only the database, so it is built here instead of wired into every module that uses the guard. */
export async function storeHasPosPlan(db: DatabaseService, storeId: string): Promise<boolean> {
  const limits = await new EntitlementsService(db).getLimits(storeId);
  return limits.posAllowed === true;
}

/** Machine-readable `code` values the POS app switches on (response body: `{ code, message }`). */
export const POS_PLAN_REQUIRED = 'POS_PLAN_REQUIRED';
export const POS_STORE_DISABLED = 'POS_STORE_DISABLED';

/** Store.status values that may not run a POS (pending = awaiting KYC review is still allowed to trade). */
const BLOCKED_STORE_STATUSES = new Set(['suspended', 'rejected']);

const OBJECT_ID = /^[a-f0-9]{24}$/i;

/**
 * Rollout switch. While `POS_ENTITLEMENT_ENFORCED` is not exactly `'true'` (the default) the guard only
 * LOGS what it would have blocked (warn level: store id + route) and lets the request through, so the
 * existing base of stores can be audited/backfilled before enforcement is turned on. Read per request, so
 * flipping the env var + restarting is the whole rollout.
 */
export const isPosEntitlementEnforced = () => process.env.POS_ENTITLEMENT_ENFORCED === 'true';
const enforced = isPosEntitlementEnforced;

/**
 * Gate for every POS route that *starts or continues selling*: the store's platform plan must
 * include POS (`posAllowed`: Grow and up, never Basic), and the store must exist and not be
 * suspended/rejected. It replaces the platform-plan trial guard (`BillingAccessGuard`) on POS routes.
 *
 * `storeHasPosPlan` is also what PosPlansService.getStatus reports, so the app's status screen
 * and this enforcement can never disagree.
 *
 * Deliberately NOT applied to PIN login, closing a session, cash adjustments, force-close, refund,
 * void, reads/reports or setup routes — an expired plan must stop selling, never trap cash in an
 * open drawer, lock a cashier out of the till, or block a customer's refund.
 *
 * Unlike BillingAccessGuard this FAILS CLOSED: a request whose store can't be resolved is
 * rejected, never waved through. The store is resolved from `:storeId` / body / query, or —
 * for routes addressed by id — from the session/sale the id belongs to.
 * Ownership is still verified by the service layer; this guard only decides entitlement.
 */
@Injectable()
export class PosEntitlementGuard implements CanActivate {
  private readonly logger = new Logger(PosEntitlementGuard.name);

  constructor(private readonly db: DatabaseService) {}

  /** Throws the block in enforce mode; in report-only mode logs it and lets the request through. */
  private block(req: any, storeId: string, reason: string, exception: ForbiddenException): true {
    if (enforced()) throw exception;
    this.logger.warn(`[report-only] would block ${req.method} ${req.route?.path ?? req.url} — store=${storeId} reason=${reason} (set POS_ENTITLEMENT_ENFORCED=true to enforce)`);
    return true;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const storeId = await this.resolveStoreId(req);
    if (!storeId) throw new BadRequestException('storeId is required');

    const r = this.db.repositories;
    const store: any = await r.storeModel.findOne({ _id: storeId, isDelete: false }).select('status').lean();
    // A missing store is never waved through, in either mode: ownership/auth is not a rollout question.
    if (!store) throw new ForbiddenException('Store not found or unauthorized');
    if (BLOCKED_STORE_STATUSES.has(store.status)) {
      return this.block(req, storeId, `store ${store.status}`, new ForbiddenException({ statusCode: 403, code: POS_STORE_DISABLED, message: 'This store is not currently allowed to use POS' }));
    }

    // POS is part of the store's PLATFORM plan (Grow and up) — there is no separate POS purchase any more. An offline sale
    // being synced is still validated for its device timestamp (max offline window, no future dates) by parseOffline; the
    // plan check itself uses the store's CURRENT plan (a platform plan keeps no per-day history to judge the sale date by).
    parseOffline(req.body);

    if (!(await storeHasPosPlan(this.db, storeId))) {
      return this.block(req, storeId, 'POS is not included in the store plan', new ForbiddenException({ statusCode: 403, code: POS_PLAN_REQUIRED, message: 'POS is not included in this store\'s plan. Upgrade to the Grow plan or higher to use it.' }));
    }
    return true;
  }

  private async resolveStoreId(req: any): Promise<string | null> {
    // POST sales/batch carries { sales: [{ sale: { storeId, … } }] } — no top-level storeId (device check 2026-12-22: the whole batch was refused with
    // 400 "storeId is required"). The batch route itself refuses any item that names another store.
    const batchStore = Array.isArray(req.body?.sales) ? req.body.sales[0]?.sale?.storeId : undefined;
    const direct = req.params?.storeId ?? req.body?.storeId ?? req.query?.storeId ?? batchStore;
    if (direct !== undefined && direct !== null) return this.asObjectId(direct);

    const r = this.db.repositories;
    if (req.params?.sessionId) {
      const id = this.asObjectId(req.params.sessionId);
      const session: any = await r.registerSessionModel.findById(id).select('storeId').lean();
      return session?.storeId ? String(session.storeId) : null;
    }
    if (req.params?.saleId) {
      const id = this.asObjectId(req.params.saleId);
      const sale: any = await r.saleModel.findById(id).select('storeId').lean();
      return sale?.storeId ? String(sale.storeId) : null;
    }
    return null;
  }

  private asObjectId(value: unknown): string {
    const s = String(value);
    if (!OBJECT_ID.test(s)) throw new BadRequestException('Invalid id');
    return s;
  }
}
