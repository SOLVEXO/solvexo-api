/* eslint-disable prettier/prettier */
import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DatabaseService } from '@/database/databaseservice';
import { REQUIRE_ACTIVE_BILLING_KEY, type RequireActiveBillingOptions } from '../decorators/require-active-billing.decorator';

/**
 * Centralized billing-status gate — the single place that ever checks
 * `SellerPlatformSubscription.status` for `'locked'`/`'trial_ended'`, so this
 * never needs to be scattered as `if (status === X)` across individual
 * controllers. Both statuses keep every other route working (login, account,
 * billing, plan selection, payment) — this guard only blocks the specific
 * routes explicitly opted in via `@RequireActiveBilling()` (product
 * create/edit, checkout/place-order). No data is touched here; this is
 * pure request-time access control. The two statuses are restricted
 * identically here — they only differ in the seller-facing COPY shown on the
 * Billing page ("choose a plan to continue" vs "payment failed"), not in
 * what's blocked.
 */
@Injectable()
export class BillingAccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly db: DatabaseService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const options = this.reflector.getAllAndOverride<RequireActiveBillingOptions | undefined>(REQUIRE_ACTIVE_BILLING_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!options) return true; // no @RequireActiveBilling() on this route

    const req = context.switchToHttp().getRequest();
    // Covers both a seller-dashboard mutation (storeId in the URL) and a
    // buyer checkout (storeId in the body) — whichever shape the route uses.
    // Buyer checkout takes the store from the buyer's JWT (create-checkout never
    // sends storeId in the body), so fall back to it — otherwise a locked store's
    // checkout resolved no store and failed open. Seller routes always carry :storeId.
    // A buyer's own store wins over anything they send: adding `?storeId=<a paying store>` must not open a locked one.
    const storeId: string | undefined =
      (options.audience === 'buyer' ? req.user?.storeId : undefined) ??
      req.params?.storeId ?? req.body?.storeId ?? req.query?.storeId;
    if (!storeId) return true; // can't resolve which store — fail open rather than break an unrelated route

    const sub = await this.db.repositories.sellerPlatformSubscriptionModel
      .findOne({ storeId, isDelete: false })
      .select('status')
      .lean();

    const forBuyer = options.audience === 'buyer';

    if (sub && (sub as any).status === 'locked') {
      throw new ForbiddenException(
        forBuyer
          ? 'This seller\'s subscription has expired — products from this store are no longer available for purchase.'
          : 'This store is currently locked — choose a plan and complete payment from the billing page to resume selling.',
      );
    }
    // 'canceled' (the Stripe subscription ended) is treated exactly like a trial that ended: choose a plan to continue.
    if (sub && ((sub as any).status === 'trial_ended' || (sub as any).status === 'canceled')) {
      throw new ForbiddenException(
        forBuyer
          ? 'This store is not currently accepting orders.'
          : 'Your free trial has ended — choose a plan from the billing page to continue selling.',
      );
    }
    // Real checkout only (see `RequireActiveBillingOptions.blockDuringTrial`'s
    // own doc comment) — a genuinely still-trialing store can otherwise build
    // freely (unlimited products/staff/etc.), matching Shopify's own real
    // trial, which disables checkout specifically until a plan is chosen.
    if (options.blockDuringTrial && sub && (sub as any).status === 'development') {
      throw new ForbiddenException(
        forBuyer
          ? 'This is a test store. It does not take real orders.'
          : 'This is a development store: it can\'t take real payments. Use draft orders to make test orders.',
      );
    }
    if (options.blockDuringTrial && sub && (sub as any).status === 'trialing') {
      throw new ForbiddenException(
        forBuyer
          ? 'This store is not currently accepting orders.'
          : 'This store is still in its free trial — choose a plan from the billing page to start accepting real orders.',
      );
    }
    return true;
  }
}
