/* eslint-disable prettier/prettier */
import { checkAccountTitle } from './account-title-match.util';
import {
  Injectable, NotFoundException, ForbiddenException,
  BadRequestException, ConflictException, OnModuleInit, Optional,
} from '@nestjs/common';
import { toStripeAmount } from '@/common/stripe-amount.util';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, ClientSession, isValidObjectId } from 'mongoose';
import { DatabaseService } from '@/database/databaseservice';
import { RequestPayoutDto } from './dto/request-payout.dto';
import { AddPayoutMethodDto } from './dto/add-payout-method.dto';
import { UpdatePayoutScheduleDto } from './dto/update-payout-schedule.dto';
import { ActivityLogService } from '@/activity-log/activity-log.service';
import { zonedMidnight, zonedParts } from '../analytics/utils/analytics-date.util';
import { formatStoreDate, resolveStoreTimeZone, storeDayKey } from '../common/store-timezone.util';
import { round } from '@/common/number.util';
import { verifyStoreExists, verifyStoreOwnershipStrict } from '@/common/store-ownership.util';
import { buildDiffMetadata } from '@/common/activity-diff.util';
import { CommissionRulesService } from '@/commission-rules/commission-rules.service';
import { AdminConfigService } from '@/admin-config/admin-config.service';
import { NotificationsService } from '@/notifications/notifications.service';
import { NOTIFICATION_TYPES } from '@/notifications/notification.types';
import { StripeConnectService } from '@/stripe-connect/stripe-connect.service';
import { PdfReportBuilder } from '@/analytics/utils/pdf-report.util';
import { periodTotals, storeReportingCurrency } from '@/analytics/utils/order-aggregation.util';
import { SellerTrustService } from '@/seller-trust/seller-trust.service';

// ── Platform fee constants ───────────────────────────────────────────────────
/** @deprecated NOT used anywhere — Solvexo follows Shopify: only the store's PLAN defines a (third-party gateway) transaction fee; there is no flat/hardcoded sale commission. Kept only so old imports keep compiling. */
export const PLATFORM_FEE_RATE       = 0;
import { PAYMENT_PROCESSING_RATE, PAYMENT_PROCESSING_FIXED } from '../common/payment-fees.const';
import { rateForPaymentRail, classifyPaymentRail } from '../commission-rules/payment-rail';
import { giftCardPaidSettlement } from '../common/seller-payout-basis.util';
export { PAYMENT_PROCESSING_RATE, PAYMENT_PROCESSING_FIXED };
export const CLEARING_DAYS           = 3;      // default — non-card rails (manual bank transfer, COD)
// Card-funded (Stripe) sales carry real chargeback exposure that can
// surface weeks after the charge — a Pakistani bank-transfer payment has no
// equivalent reversal mechanism once sent. Holding card-funded proceeds
// longer before they become payout-eligible is the direct mitigation for
// "chargeback arrives after the seller has already been paid out".
export const CLEARING_DAYS_CARD      = 14;
function clearingDaysForRail(paymentMethodType: string): number {
  return paymentMethodType === 'stripe' ? CLEARING_DAYS_CARD : CLEARING_DAYS;
}

/** Currency-aware amount formatting for CSV export — every other currency-agnostic $-literal in this file was a latent multi-currency bug waiting to happen; this is the one shared spot so it can't drift per call site. */
function amountFmt(n: number, currency: string): string {
  return currency === 'USD' ? `$ ${n.toFixed(2)}` : `${currency} ${n.toFixed(2)}`;
}

/** First and last month (1-12) of each tax report period. */
const PERIOD_MONTHS: Record<string, [number, number]> = { q1: [1, 3], q2: [4, 6], q3: [7, 9], q4: [10, 12], annual: [1, 12] };

/** "1 Jan 2026 – 31 Mar 2026": the period's own calendar days, the same whatever zone it was generated in. */
function periodDays(year: number, period: string): string {
  const [first, last] = PERIOD_MONTHS[period] ?? PERIOD_MONTHS.annual;
  const day = (d: number) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  return `${day(Date.UTC(year, first - 1, 1))} – ${day(Date.UTC(year, last, 0))}`;
}

@Injectable()
export class FinanceService implements OnModuleInit {
  constructor(
    private readonly db: DatabaseService,
    private readonly activityLogService: ActivityLogService,
    private readonly commissionRulesService: CommissionRulesService,
    private readonly adminConfigService: AdminConfigService,
    private readonly notificationsService: NotificationsService,
    private readonly stripeConnectService: StripeConnectService,
    @InjectConnection() private readonly connection: Connection,
    // Seller trust: refuses payouts while a store is verification-limited or on a manual admin hold.
    @Optional() private readonly sellerTrust?: SellerTrustService,
  ) {}

  // ── Shorthand repo getters ───────────────────────────────────────────────

  private get balanceModel()   { return this.db.repositories.sellerBalanceModel; }
  private get txModel()        { return this.db.repositories.transactionModel; }
  private get payoutModel()    { return this.db.repositories.payoutModel; }
  private get methodModel()    { return this.db.repositories.payoutMethodModel; }
  private get scheduleModel()  { return this.db.repositories.payoutScheduleModel; }
  private get taxModel()       { return this.db.repositories.taxReportModel; }
  private get storeModel()     { return this.db.repositories.storeModel; }
  private get sellerModel()    { return this.db.repositories.sellerModel; }

  /**
   * One-time cleanup: the page used to load the dashboard and the payout-method list at the same
   * moment, and both created the system-managed `stripe_connect` method — leaving two identical rows.
   * Keep the oldest per store, repoint schedules that referenced a removed row, then (re)build the
   * unique index that now makes a second row impossible. Never throws — boot must not depend on it.
   */
  async onModuleInit(): Promise<void> {
    try {
      const dupes: any[] = await this.methodModel.aggregate([
        { $match: { type: 'stripe_connect' } },
        { $sort: { createdAt: 1 } },
        { $group: { _id: '$storeId', ids: { $push: '$_id' }, anyDefault: { $max: '$isDefault' }, n: { $sum: 1 } } },
        { $match: { n: { $gt: 1 } } },
      ]);
      for (const d of dupes) {
        const [keep, ...extra] = d.ids;
        await this.scheduleModel.updateMany({ defaultPayoutMethodId: { $in: extra.map(String) } }, { $set: { defaultPayoutMethodId: String(keep) } });
        await this.methodModel.deleteMany({ _id: { $in: extra } });
        if (d.anyDefault) await this.methodModel.updateOne({ _id: keep }, { $set: { isDefault: true } });
      }
      if (dupes.length) await this.methodModel.createIndexes();
    } catch (err: any) {
      console.error('Stripe Connect payout-method dedupe failed:', err?.message);
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private round(n: number) { return round(n); }

  /**
   * Every multi-document ledger mutation (balance + transaction rows, or
   * balance + payout + transaction rows) runs inside a real Mongo session
   * transaction — a crash or error partway through rolls the whole write
   * back instead of leaving a balance updated with no matching ledger entry
   * (or vice versa). MongoDB Atlas is always a replica set, so transactions
   * are available in every environment this API runs in.
   */
  private async withTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    return this.connection.transaction(fn);
  }

  private async verifyStoreOwnership(sellerId: string, storeId: string) {
    return verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
  }

  /** Admin-facing equivalent — admins may act on any store, so this only checks the store exists (not who owns it). */
  private async verifyStoreExistsForAdmin(storeId: string) {
    return verifyStoreExists(this.storeModel, storeId);
  }

  /**
   * A store can hold a balance in more than one currency — e.g. USD from
   * Stripe sales and PKR from Pakistan manual-transfer sales — cleared and
   * paid out independently (see SellerBalance.currency). Defaults to 'USD'
   * so every pre-existing caller (all of which predate multi-currency
   * support) keeps behaving exactly as before.
   */
  async getOrCreateBalance(storeId: string, sellerId: string, currency = 'USD', session?: ClientSession) {
    let balance = await this.balanceModel.findOne({ storeId, currency }, null, { session });
    if (!balance) {
      balance = new this.balanceModel({ storeId, sellerId, currency });
      await balance.save({ session });
    }
    return balance;
  }

  private async getOrCreateSchedule(storeId: string, sellerId: string, currency = 'USD') {
    let schedule = await this.scheduleModel.findOne({ storeId, currency });
    if (!schedule) {
      // Compute next Monday as default nextPayoutAt
      const nextMonday = new Date();
      nextMonday.setDate(nextMonday.getDate() + ((1 + 7 - nextMonday.getDay()) % 7 || 7));
      nextMonday.setHours(9, 0, 0, 0);
      schedule = await this.scheduleModel.create({ storeId, sellerId, currency, nextPayoutAt: nextMonday });
    }
    return schedule;
  }

  /**
   * Keeps this store's system-managed `stripe_connect` PayoutMethod in sync
   * with the seller's real Stripe Connect account (`Seller.stripeConnect*`,
   * kept fresh by StripeConnectService.applyAccountUpdate via the onboarding
   * return-flow sync and the `account.updated` webhook — this method never
   * calls Stripe itself, it only reads that already-cached state). Called
   * from every read/write path that touches payout methods so the method
   * list is never stale by more than "however long since the seller's
   * Connect status last changed."
   *
   * Stripe Connect transfers settle in the platform's own processing
   * currency (USD here — see PaymentService's hardcoded `currency:'usd'` on
   * every Stripe call) — a seller's PKR wallet (Pakistani bank
   * transfer/JazzCash/Easypaisa sales) has no Stripe-automatable rail at
   * all, since Stripe doesn't operate in Pakistan. That wallet keeps using
   * the existing manual admin-approval payout flow — a real, disclosed
   * platform/geography limitation, not something faked around here.
   */
  private async ensureStripeConnectPayoutMethod(storeId: string, sellerId: string): Promise<void> {
    const info = await this.stripeConnectService.getPayoutEligibility(storeId);
    const existing = await this.methodModel.findOne({ storeId, type: 'stripe_connect' });

    if (!info) {
      // Seller has no Connect account (yet, or ever) — if a method row
      // exists from a since-disconnected account, deactivate it rather than
      // deleting (preserves payout history's `payoutMethodSnapshot` trail).
      if (existing && existing.status !== 'inactive') {
        existing.status = 'inactive';
        await existing.save();
      }
      return;
    }

    const targetStatus = info.eligible ? 'active' : (info.status === 'restricted' ? 'inactive' : 'pending_verification');

    if (!existing) {
      const isFirstUsdMethod = !(await this.methodModel.exists({ storeId, currency: 'USD' }));
      try {
        await this.methodModel.create({
          storeId,
          sellerId,
          type: 'stripe_connect',
          currency: 'USD',
          externalAccountId: info.accountId,
          status: targetStatus,
          isDefault: isFirstUsdMethod,
          autoManaged: true,
        });
      } catch (err: any) {
        // A concurrent request created it first (unique index) — that row is the one.
        if (err?.code !== 11000) throw err;
      }
      return;
    }

    if (existing.externalAccountId !== info.accountId || existing.status !== targetStatus) {
      existing.externalAccountId = info.accountId;
      existing.status = targetStatus;
      await existing.save();
    }
  }

  /**
   * Flags (or clears the flag on) a seller balance that's gone negative —
   * typically because a refund/chargeback reversal exceeded what was still
   * held after the seller already withdrew it (see Module 5 of the payout
   * spec: "do not silently fail or ignore this case"). The negative balance
   * itself is the debt — future sales naturally pay it down as
   * `pendingBalance`/`availableBalance` climb back toward zero; this just
   * makes the situation visible to admins (`isFlaggedForReview`) instead of
   * it being a number buried in a list. Mutates `balance` in place; caller
   * is responsible for saving it.
   */
  /**
   * `.lean()` bypasses Mongoose schema defaults (same gotcha `getDashboard`
   * already normalizes `currency` for) — a `Payout` row written before
   * `railType` existed on the schema comes back with the field entirely
   * absent from a `.lean()` read, not defaulted to `'manual'`. Left alone,
   * every legacy payout would be neither offered the admin approve/reject
   * actions (frontend checks `railType === 'manual'`) nor treated as
   * automated — normalize once, here, wherever a lean list of payouts is
   * returned to a caller.
   */
  /**
   * Atomic payout status transition: only succeeds if the payout is still in one of `from`.
   * A lost race throws 409 with no side effects, so callers can safely move money afterwards.
   * Mirrors the conditional claim used for order status changes.
   */
  private async claimPayoutStatus(
    payout: any, from: string[], to: string, set: Record<string, any> = {}, session?: ClientSession,
  ): Promise<void> {
    const res: any = await this.payoutModel.updateOne(
      { _id: payout._id, status: { $in: from } },
      { $set: { status: to, ...set } },
      { session },
    );
    if (!res?.modifiedCount) {
      throw new ConflictException('This payout was just updated by someone else — refresh and try again.');
    }
    payout.status = to;
    Object.assign(payout, set);
  }

  private readonly normalizeRailType =(p: any) => ({ ...p, railType: p.railType || 'manual' });

  private reevaluateDebtFlag(balance: any, reason?: string): { justFlagged: boolean; justCleared: boolean } {
    const isNegative = balance.availableBalance < 0 || balance.pendingBalance < 0;
    const wasFlagged = balance.isFlaggedForReview;

    if (isNegative && !wasFlagged) {
      balance.isFlaggedForReview = true;
      balance.flaggedReason = reason ?? 'Available or pending balance went negative';
      balance.flaggedAt = new Date();
      return { justFlagged: true, justCleared: false };
    }
    if (!isNegative && wasFlagged) {
      balance.isFlaggedForReview = false;
      balance.flaggedReason = null;
      balance.flaggedAt = null;
      return { justFlagged: false, justCleared: true };
    }
    return { justFlagged: false, justCleared: false };
  }

  /**
   * Aggregate revenue and fee totals for a date range, scoped to ONE
   * currency — summing USD and PKR transaction amounts together would
   * produce a meaningless number, so every caller must resolve which
   * currency's stats it wants (see `getDashboard`, which now computes this
   * once per currency the store actually holds).
   */
  private async getPeriodStats(storeId: string, from: Date, to: Date, currency: string) {
    const [agg, taxAgg, taxRefundAgg] = await Promise.all([
      this.txModel.aggregate([
        { $match: { storeId, currency, status: 'completed', createdAt: { $gte: from, $lte: to } } },
        {
          $group: {
            _id: '$type',
            total: { $sum: { $abs: '$amount' } },
            count: { $sum: 1 },
          },
        },
      ]),
      // Sales tax actually collected from buyers (stamped on each sale row at completion) — never an estimate.
      // `pending` sales (still clearing) count too: the buyer already paid that tax.
      this.txModel.aggregate([
        { $match: { storeId, currency, type: 'sale', status: { $ne: 'failed' }, createdAt: { $gte: from, $lte: to } } },
        { $group: { _id: null, tax: { $sum: { $ifNull: ['$metadata.taxCollected', 0] } } } },
      ]),
      // …minus the tax that went back to buyers with refunds (stamped on each refund row since refunds are recorded for
      // directly-settled sales too).
      this.txModel.aggregate([
        { $match: { storeId, currency, type: 'refund', status: { $ne: 'failed' }, createdAt: { $gte: from, $lte: to } } },
        { $group: { _id: null, tax: { $sum: { $ifNull: ['$metadata.taxRefunded', 0] } } } },
      ]),
    ]);
    const stats: Record<string, number> = { sale: 0, fee: 0, refund: 0, payout: 0, tax: 0 };
    for (const row of agg) stats[row._id] = this.round(row.total);
    stats.tax = Math.max(0, this.round((taxAgg?.[0]?.tax ?? 0) - (taxRefundAgg?.[0]?.tax ?? 0)));
    return stats;
  }

  /** "2.9% + <fixed part in the store's currency>" — the fixed $0.30 converted at the latest rate (USD stays $0.30). */
  private async processingFeeText(currency: string): Promise<string> {
    const pct = `${+(PAYMENT_PROCESSING_RATE * 100).toFixed(2)}%`;
    if (currency === 'USD') return `${pct} + $ ${PAYMENT_PROCESSING_FIXED.toFixed(2)}`;
    const row: any = await this.db.repositories.exchangeRateModel
      .findOne({ currency, isRejected: false, effectiveFrom: { $lte: new Date() } })
      .sort({ effectiveFrom: -1 }).select('ratePerUSD').lean();
    return row?.ratePerUSD > 0
      ? `${pct} + ${currency} ${(PAYMENT_PROCESSING_FIXED * row.ratePerUSD).toFixed(2)}`
      : `${pct} + $ ${PAYMENT_PROCESSING_FIXED.toFixed(2)}`;
  }

  /** Compute next scheduled payout date from current schedule */
  private computeNextPayoutDate(schedule: any): Date | null {
    const now = new Date();
    const next = new Date(now);

    if (schedule.frequency === 'weekly') {
      const target = schedule.dayOfWeek;
      const diff = (target + 7 - now.getDay()) % 7 || 7;
      next.setDate(now.getDate() + diff);
    } else if (schedule.frequency === 'biweekly') {
      next.setDate(now.getDate() + 14);
    } else if (schedule.frequency === 'monthly') {
      next.setMonth(now.getMonth() + 1);
      next.setDate(Math.min(schedule.dayOfMonth, 28));
    } else if (schedule.frequency === 'daily') {
      next.setDate(now.getDate() + 1);
    } else {
      return null;
    }
    next.setHours(9, 0, 0, 0);
    return next;
  }

  /** Get quarterly date range for a given year and period */
  /** Calendar boundaries of a tax period in the STORE's time zone. */
  private getPeriodDateRange(year: number, period: string, timeZone = 'UTC'): { from: Date; to: Date } {
    const [first, last] = PERIOD_MONTHS[period];
    return {
      from: zonedMidnight(year, first, 1, timeZone),
      to: new Date(zonedMidnight(year, last + 1, 1, timeZone).getTime() - 1),
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // DASHBOARD
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Multi-currency wallet dashboard — a store can hold entirely separate
   * balances (USD from Stripe sales, PKR from Pakistan manual-transfer
   * sales), each with its own schedule/default-method/pending-payout, so
   * this returns one `wallets[]` entry per currency the store actually has
   * a balance or schedule document in (defaulting to just `['USD']` for a
   * brand-new store with neither yet) instead of a single flat balance —
   * a PKR-earning seller must never see "$0 available" just because their
   * balance happens to live in a different currency document.
   */
  async getDashboard(sellerId: string, storeId: string) {
    const store: any = await this.verifyStoreOwnership(sellerId, storeId);
    // A store with no ledger activity yet (e.g. every sale is a card sale settled by Stripe) still shows its
    // OWN currency, never a phantom USD wallet.
    const storeCurrency: string = String(store?.baseCurrency || 'USD').toUpperCase();
    await this.ensureStripeConnectPayoutMethod(storeId, sellerId);

    // "This month" / "last month" follow the STORE's time zone (like the analytics reports), not the server's.
    const tz = resolveStoreTimeZone(store);
    const now = new Date();
    const local = zonedParts(now, tz);
    const thisMonthStart = zonedMidnight(local.year, local.month, 1, tz);
    const lastMonthStart = zonedMidnight(local.year, local.month - 1, 1, tz);
    const lastMonthEnd   = new Date(thisMonthStart.getTime() - 1);

    const [rawBalances, rawSchedules, rawMethods, rawPendingPayouts, commissionRate] = await Promise.all([
      this.balanceModel.find({ storeId }).lean(),
      this.scheduleModel.find({ storeId }).lean(),
      this.methodModel.find({ storeId }).lean(),
      this.payoutModel.find({ storeId, status: { $in: ['pending', 'processing'] } }).sort({ createdAt: -1 }).lean(),
      this.commissionRulesService.resolveRate(storeId),
    ]);

    // `.lean()` bypasses Mongoose schema defaults, so a document saved before
    // `currency` existed on these schemas comes back with the field entirely
    // absent rather than defaulted to 'USD' — left alone that creates a
    // phantom extra "currency" bucket below. Normalize once, here, so this
    // can never happen again regardless of what's actually stored.
    const balances = (rawBalances as any[]).map((b) => ({ ...b, currency: b.currency || 'USD' }));
    const schedules = (rawSchedules as any[]).map((s) => ({ ...s, currency: s.currency || 'USD' }));
    const methods = (rawMethods as any[]).map((m) => ({ ...m, currency: m.currency || 'USD' }));
    const pendingPayouts = (rawPendingPayouts as any[]).map((p) => ({ ...p, currency: p.currency || 'USD' }));

    const currencies = [...new Set([
      ...(balances as any[]).map((b) => b.currency),
      ...(schedules as any[]).map((s) => s.currency),
    ])];
    if (currencies.length === 0) currencies.push(storeCurrency);

    const wallets = await Promise.all(currencies.map(async (currency) => {
      const balance = (balances as any[]).find((b) => b.currency === currency) ?? {
        availableBalance: 0, pendingBalance: 0, totalRevenue: 0, totalFees: 0, totalRefunds: 0, totalPayouts: 0,
        isFlaggedForReview: false, flaggedReason: null,
      };
      const schedule = (schedules as any[]).find((s) => s.currency === currency) ?? {
        frequency: 'weekly', isEnabled: true, minimumAmount: currency === 'PKR' ? 1500 : 5, nextPayoutAt: null,
      };
      const defaultMethod = (methods as any[]).find((m) => m.currency === currency && m.isDefault) ?? null;
      const pendingPayout = (pendingPayouts as any[]).find((p) => p.currency === currency) ?? null;

      const [thisMonth, lastMonth, hasPayoutHistory] = await Promise.all([
        this.getPeriodStats(storeId, thisMonthStart, now, currency),
        this.getPeriodStats(storeId, lastMonthStart, lastMonthEnd, currency),
        this.payoutModel.exists({ storeId, currency }),
      ]);
      // Option A: new sales never enter a platform-held balance (card -> the seller's own Stripe account, COD / transfer /
      // own gateway -> the seller directly). The balance / withdraw / payout-schedule UI is only for stores that still
      // hold money here (older platform-held sales) or have payout history.
      const hasLegacyBalance = (balance.availableBalance ?? 0) !== 0 || (balance.pendingBalance ?? 0) !== 0
        || (balance.totalPayouts ?? 0) > 0 || !!hasPayoutHistory || !!pendingPayout;
      // The store's own currency shows the SAME "Net sales" as Analytics (cancelled and refunded money left out).
      // A legacy wallet in another currency has no order-based figure, so it keeps its ledger sales.
      let netThis = thisMonth.sale;
      let netLast = lastMonth.sale;
      if (currency === storeCurrency) {
        const scope = { 'sellerOrders.storeId': storeId };
        const { orderModel, exchangeRateModel } = this.db.repositories;
        const rc = await storeReportingCurrency(exchangeRateModel, storeCurrency);
        const [a, b] = await Promise.all([
          periodTotals(orderModel, thisMonthStart, now, scope, rc),
          periodTotals(orderModel, lastMonthStart, lastMonthEnd, scope, rc),
        ]);
        netThis = a.netRevenue;
        netLast = b.netRevenue;
      }
      const revenueGrowth = netLast > 0 ? this.round(((netThis - netLast) / netLast) * 100) : 0;

      return {
        currency,
        hasLegacyBalance,
        availableBalance: balance.availableBalance,
        pendingBalance: balance.pendingBalance,
        isFlaggedForReview: balance.isFlaggedForReview ?? false,
        flaggedReason: balance.flaggedReason ?? null,
        nextPayout: {
          pendingAmount: pendingPayout?.amount ?? null,
          scheduledAt: schedule.nextPayoutAt,
          method: defaultMethod
            ? { type: defaultMethod.type, bankName: defaultMethod.bankName, last4: defaultMethod.accountLast4 }
            : null,
        },
        summary: {
          thisMonthRevenue: netThis,
          revenueGrowthPercent: revenueGrowth,
          platformFees: thisMonth.fee,
          totalPaidOut: balance.totalPayouts,
          // Real sales tax collected this month (key kept for API compatibility; it used to be a flat 15% guess).
          pendingTax: thisMonth.tax,
        },
        payoutSchedule: {
          frequency: schedule.frequency,
          isEnabled: schedule.isEnabled,
          minimumAmount: schedule.minimumAmount,
          nextPayoutAt: schedule.nextPayoutAt,
        },
      };
    }));

    return {
      wallets,
      feeBreakdown: {
        marketplaceListingFee: 'Free',
        // Shopify-style: no commission on card sales through Solvexo Payments or on COD/bank transfer;
        // the plan's rate applies only to third-party gateways (unless a custom per-seller rate was agreed).
        transactionFee: commissionRate.source === 'seller_override'
          ? `${(commissionRate.rate * 100).toFixed(2)}% per sale (custom rate agreed with Solvexo)`
          : `0% on card sales (Solvexo Payments), COD and bank transfer — ${(commissionRate.rate * 100).toFixed(2)}% only on third-party payment gateways`,
        transactionFeeSource: commissionRate.source,
        paymentProcessing: `${await this.processingFeeText(storeCurrency)} (card payments only — not charged for COD or bank transfer)`,
        digitalDelivery: 'Included',
        aiCredits: '750 / month',
      },
    };
  }

  /**
   * Real, DETERMINISTIC upcoming-payout forecast — deliberately NOT the same
   * statistical trend+seasonality technique used elsewhere (Inventory
   * Reorder/Sales Forecast/Trending Products/Weekday Performance/Admin
   * Growth Forecast) — money moving from `pendingBalance` to
   * `availableBalance` is never a guess here, it's a known scheduled fact:
   * every still-`pending` sale transaction already carries its own real
   * `metadata.clearingDays` (the same field `processClearingBalances`
   * itself reads as the single source of truth for when a sale actually
   * clears), so exactly when its `netAmount` becomes withdrawable is
   * computable directly, not forecast. Buckets are cumulative ("available
   * WITHIN N days"), grouped per currency (a USD and a PKR balance are never
   * summed). A transaction already past its own eligible date (the hourly
   * `processClearingBalances` cron just hasn't run yet) is correctly folded
   * into the very next bucket, not dropped or double-counted.
   */
  async getPayoutForecast(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const pendingSales = await this.txModel.find({ storeId, type: 'sale', status: 'pending' }).lean();
    const now = Date.now();

    const buckets = new Map<string, { next7Days: number; next14Days: number; next30Days: number; beyond30Days: number }>();
    for (const tx of pendingSales as any[]) {
      const netAmount = tx.metadata?.netAmount ?? 0;
      if (netAmount <= 0) continue;
      const clearingDays = tx.metadata?.clearingDays ?? CLEARING_DAYS;
      const eligibleAt = new Date(tx.createdAt).getTime() + clearingDays * 24 * 60 * 60 * 1000;
      const daysUntilEligible = (eligibleAt - now) / (24 * 60 * 60 * 1000);
      const currency = tx.currency || 'USD';
      if (!buckets.has(currency)) buckets.set(currency, { next7Days: 0, next14Days: 0, next30Days: 0, beyond30Days: 0 });
      const b = buckets.get(currency)!;
      if (daysUntilEligible <= 7) b.next7Days = this.round(b.next7Days + netAmount);
      if (daysUntilEligible <= 14) b.next14Days = this.round(b.next14Days + netAmount);
      if (daysUntilEligible <= 30) b.next30Days = this.round(b.next30Days + netAmount);
      else b.beyond30Days = this.round(b.beyond30Days + netAmount);
    }

    return Array.from(buckets.entries()).map(([currency, b]) => ({ currency, ...b }));
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // TRANSACTIONS
  // ═══════════════════════════════════════════════════════════════════════════

  /** Shared filter builder — used by the seller's own transaction list/export and by the admin platform-wide equivalents. */
  private buildTransactionFilter(query: any, extra?: Record<string, any>): Record<string, any> {
    const filter: Record<string, any> = { ...extra };
    if (query.type)    filter.type   = query.type;
    if (query.status)  filter.status = query.status;
    if (query.storeId) filter.storeId = query.storeId;
    if (query.sellerId) filter.sellerId = query.sellerId;
    if (query.currency) filter.currency = query.currency;
    if (query.from || query.to) {
      filter.createdAt = {};
      if (query.from) filter.createdAt.$gte = new Date(query.from);
      if (query.to)   filter.createdAt.$lte = new Date(query.to);
    }
    return filter;
  }

  /** Shared paginated transaction query — used by both the seller and admin transaction-list endpoints. */
  private async queryTransactions(filter: Record<string, any>, query: any, maxLimit = 100) {
    const page  = Math.max(1, parseInt(query.page) || 1);
    const limit = Math.min(maxLimit, parseInt(query.limit) || 20);
    const skip  = (page - 1) * limit;

    const [transactions, total] = await Promise.all([
      this.txModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.txModel.countDocuments(filter),
    ]);

    return { transactions, total, page, limit, pages: Math.ceil(total / limit) };
  }

  /** `store` set = the seller's own export (their calendar days); unset = the platform's, in UTC. */
  private transactionsToCsv(txs: any[], store?: any): string {
    const header = 'Date,Store,Description,Type,Currency,Amount,Balance After,Status\n';
    const rows = txs.map((t: any) => {
      const date = storeDayKey(t.createdAt, store);
      const currency = t.currency || 'USD';
      const amount = t.amount >= 0 ? `+${amountFmt(t.amount, currency)}` : `-${amountFmt(Math.abs(t.amount), currency)}`;
      return `"${date}","${t.storeId}","${t.description}","${t.type}","${currency}","${amount}","${amountFmt(t.balanceAfter, currency)}","${t.status}"`;
    }).join('\n');
    return header + rows;
  }

  async getTransactions(sellerId: string, storeId: string, query: any) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const filter = this.buildTransactionFilter(query, { storeId });
    return this.queryTransactions(filter, query);
  }

  async exportTransactionsCsv(sellerId: string, storeId: string, query: any): Promise<string> {
    const store = await this.verifyStoreOwnership(sellerId, storeId);
    const filter = this.buildTransactionFilter(query, { storeId });
    const txs = await this.txModel.find(filter).sort({ createdAt: -1 }).limit(5000).lean();
    return this.transactionsToCsv(txs, store);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PAYOUTS
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Core debit + payout-record + ledger-entry write shared by the seller's
   * on-demand "Withdraw" (`requestPayout`) and the scheduled auto-payout
   * batch (`processScheduledPayouts`) — both are the same money movement,
   * differing only in who/what triggered it (`source`) and where the amount
   * came from. Caller must already be inside `withTransaction`.
   */
  private async debitAndCreatePayout(
    session: ClientSession,
    storeId: string, sellerId: string, currency: string, amount: number,
    method: any, notes: string | null, source: 'seller_manual' | 'scheduled_auto',
  ) {
    const balance = await this.getOrCreateBalance(storeId, sellerId, currency, session);
    if (amount > balance.availableBalance) {
      // Option A: new sales never enter a platform-held balance. A store with no history here has nothing to withdraw — say so
      // plainly instead of a confusing "insufficient balance".
      if ((balance.availableBalance ?? 0) <= 0 && (balance.pendingBalance ?? 0) <= 0 && (balance.totalPayouts ?? 0) <= 0) {
        throw new BadRequestException(
          'This store has no platform-held balance to withdraw. Card payments are paid out by Stripe to your own account, and COD / bank-transfer money is already with you.',
        );
      }
      throw new BadRequestException(`Insufficient balance — available: ${currency} ${balance.availableBalance.toFixed(2)}`);
    }

    const balanceBefore = balance.availableBalance;
    balance.availableBalance = this.round(balance.availableBalance - amount);
    balance.totalPayouts = this.round(balance.totalPayouts + amount);
    await balance.save({ session });

    const payout = new this.payoutModel({
      storeId,
      sellerId,
      amount,
      currency,
      payoutMethodId: method._id?.toString?.() ?? method.payoutMethodId,
      payoutMethodSnapshot: {
        type: method.type,
        bankName: method.bankName,
        accountLast4: method.accountLast4 ?? undefined,
      },
      notes: notes || null,
      status: 'processing',
      source,
      railType: method.type === 'stripe_connect' ? 'stripe_connect' : 'manual',
    });
    await payout.save({ session });

    const tx = new this.txModel({
      storeId,
      sellerId,
      currency,
      type: 'payout',
      amount: -amount,
      balanceBefore,
      balanceAfter: balance.availableBalance,
      description: `Payout — ${method.bankName || method.type} ••${method.accountLast4 || ''}`,
      referenceId: (payout as any)._id.toString(),
      referenceType: 'payout',
      status: 'completed',
    });
    await tx.save({ session });

    return payout;
  }

  /**
   * Reverses a payout's ledger effect — credits the amount back to
   * `availableBalance`, decrements `totalPayouts`, writes a reversing
   * `adjustment` transaction (the original entries are never edited/
   * deleted, matching this ledger's append-only convention everywhere
   * else). Shared by three real callers: `adminRejectPayout` (a manual-rail
   * payout an admin declines before sending anything), a failed Stripe
   * Transfer creation (`runStripeConnectTransfer`'s catch branch — the
   * transfer never left the platform balance), and an actual reversal of an
   * already-completed Stripe transfer (`handleConnectTransferReversed`,
   * where money DID move and is now being clawed back).
   */
  /**
   * `newStatus` is applied to the payout INSIDE the same transaction as the
   * balance credit + reversing ledger entry — deliberately not left for the
   * caller to save separately beforehand. Splitting those into two writes
   * would reopen exactly the failure mode this ledger's transactional
   * design elsewhere is built to avoid: if the balance-credit transaction
   * failed after the payout had already been saved as 'failed'/'reversed',
   * the seller's money would be gone from their balance with no payout
   * record correctly reflecting that it never sent — a silent debt.
   */
  private async reverseLedgerForPayout(
    payout: any,
    newStatus: 'failed' | 'reversed',
    reason: string,
    extraTxDescription?: string,
    from: string[] = ['pending', 'processing'],
  ): Promise<void> {
    const currency = payout.currency || 'USD';
    await this.withTransaction(async (session) => {
      // Claim the status change first: of two concurrent reversals (double click, webhook
      // redelivery) only one gets past here, so the balance is credited back exactly once.
      await this.claimPayoutStatus(
        payout, from, newStatus,
        { ...(newStatus === 'failed' ? { failureReason: reason } : {}), processedAt: new Date() },
        session,
      );

      const balance = await this.getOrCreateBalance(payout.storeId, payout.sellerId, currency, session);
      const balanceBefore = balance.availableBalance;
      balance.availableBalance = this.round(balance.availableBalance + payout.amount);
      balance.totalPayouts = this.round(balance.totalPayouts - payout.amount);
      this.reevaluateDebtFlag(balance);
      await balance.save({ session });

      const tx = new this.txModel({
        storeId: payout.storeId,
        sellerId: payout.sellerId,
        currency,
        type: 'adjustment',
        amount: payout.amount,
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description: extraTxDescription ?? `Payout reversed — funds returned (${reason})`,
        referenceId: (payout._id ?? payout.id)?.toString?.(),
        referenceType: 'payout',
        status: 'completed',
        metadata: { reason },
      });
      await tx.save({ session });
    });
  }

  /**
   * The actual automation: moves money out of the platform's own Stripe
   * balance into the seller's connected account via a real Transfer API
   * call — no admin has to manually wire anything or click "Approve" for
   * this rail. Called right after `debitAndCreatePayout`'s transaction has
   * already committed (a Stripe API call must never happen from inside a
   * Mongo transaction — if the transfer succeeds but the DB commit then
   * failed to roll back, money would have left the platform with nothing to
   * show for it).
   *
   * Success ends the payout's lifecycle here, at 'completed' — once the
   * Transfer succeeds, the money has left Solvexo's ledger and is now
   * sitting in the seller's OWN Stripe balance (legally and financially
   * theirs), exactly the point at which Shopify's own "Payouts" list marks
   * a payout as sent. Whatever Stripe does next (its own scheduled sweep of
   * that connected account's balance to the seller's actual bank, per that
   * account's own payout settings) is between Stripe and the seller — the
   * same way Shopify's docs separately disclose a further 1-3 business days
   * of bank processing time AFTER a payout already shows as paid.
   */
  private async runStripeConnectTransfer(payout: any, method: any): Promise<void> {
    const idempotencyKey = `payout-transfer-${payout._id}`;
    try {
      const transfer = await this.stripeConnectService.createTransfer(
        method.externalAccountId,
        toStripeAmount(payout.amount, payout.currency || 'usd'),
        payout.currency || 'usd',
        idempotencyKey,
        { payoutId: String(payout._id), storeId: payout.storeId, sellerId: payout.sellerId },
      );

      payout.status = 'completed';
      payout.stripeTransferId = transfer.id;
      payout.processedAt = new Date();
      await payout.save();

      this.activityLogService.log({
        storeId: payout.storeId,
        category: 'finance',
        action: 'payout_auto_completed',
        description: `Payout of ${payout.currency} ${payout.amount.toFixed(2)} sent automatically via Stripe Connect (transfer ${transfer.id})`,
        actorId: 'system',
        actorRole: 'system',
        targetId: String(payout._id),
        targetType: 'payout',
      });

      this.notificationsService.notify({
        recipientId: payout.sellerId,
        recipientRole: 'seller',
        storeId: payout.storeId,
        type: NOTIFICATION_TYPES.PAYOUT_COMPLETED,
        title: 'Payout completed',
        body: `Your ${payout.currency} ${payout.amount.toFixed(2)} payout was sent automatically via Stripe.`,
        data: { payoutId: String(payout._id) },
      }).catch(() => {});
    } catch (err: any) {
      const reason = err?.message?.slice(0, 500) || 'Stripe transfer failed';

      // The transfer call itself never left the platform balance — this is
      // a real reversal of the LEDGER debit only, not a Stripe-side undo.
      // `reverseLedgerForPayout` sets payout.status/failureReason itself,
      // atomically with the balance credit.
      await this.reverseLedgerForPayout(payout, 'failed', reason, `Payout failed — funds returned (${reason})`);

      this.activityLogService.log({
        storeId: payout.storeId,
        category: 'finance',
        action: 'payout_auto_failed',
        description: `Automated Stripe Connect payout of ${payout.currency} ${payout.amount.toFixed(2)} failed: ${reason}`,
        actorId: 'system',
        actorRole: 'system',
        targetId: String(payout._id),
        targetType: 'payout',
        isSecurityAlert: true,
      });

      this.notificationsService.notify({
        recipientId: payout.sellerId,
        recipientRole: 'seller',
        storeId: payout.storeId,
        type: NOTIFICATION_TYPES.PAYOUT_REJECTED,
        title: 'Payout failed',
        body: `Your ${payout.currency} ${payout.amount.toFixed(2)} payout could not be sent (${reason}) — the funds have been returned to your available balance.`,
        data: { payoutId: String(payout._id), reason },
      }).catch(() => {});
    }
  }

  /**
   * Shared tail for both reversal paths below — flips the payout to
   * 'reversed', reverses its ledger effect, flags the balance for review
   * (a reversal is always an unusual event worth a human glancing at, even
   * though it's self-healing), logs, and notifies the seller.
   */
  private async applyPayoutReversed(payout: any, reason: string, actorId: string, actorRole: 'system' | 'admin'): Promise<void> {
    await this.reverseLedgerForPayout(payout, 'reversed', reason, 'Payout reversed — funds returned', ['completed']);

    await this.balanceModel.updateOne(
      { storeId: payout.storeId, currency: payout.currency || 'USD' },
      { $set: { isFlaggedForReview: true, flaggedReason: `Payout ${payout._id} was reversed (${reason})`, flaggedAt: new Date() } },
    );

    this.activityLogService.log({
      storeId: payout.storeId,
      category: 'finance',
      action: 'payout_reversed',
      description: `Payout of ${payout.currency} ${payout.amount.toFixed(2)} was reversed (${reason})`,
      actorId,
      actorRole,
      targetId: String(payout._id),
      targetType: 'payout',
      isSecurityAlert: true,
    });

    this.notificationsService.notify({
      recipientId: payout.sellerId,
      recipientRole: 'seller',
      storeId: payout.storeId,
      type: NOTIFICATION_TYPES.PAYOUT_REJECTED,
      title: 'Payout reversed',
      body: `Your ${payout.currency} ${payout.amount.toFixed(2)} payout was reversed (${reason}). Contact support if this looks wrong.`,
      data: { payoutId: String(payout._id) },
    }).catch(() => {});
  }

  /**
   * Handles a `transfer.reversed` Stripe Connect event (see PaymentService's
   * webhook handler) — a previously-completed automated payout is being
   * clawed back, e.g. Stripe itself later found the connected account
   * fraudulent/restricted. Distinct from `runStripeConnectTransfer`'s
   * failure branch: that one never moved money at all; this one DID, and
   * Stripe is now undoing it. Idempotent against a redelivered webhook via
   * the payout's own status guard (only a 'completed' stripe_connect payout
   * can be reversed) — combined with the generic Stripe-event dedup already
   * done in PaymentService.stripeWebhook before this is ever called.
   */
  async handleConnectTransferReversed(transferId: string): Promise<void> {
    const payout = await this.payoutModel.findOne({ stripeTransferId: transferId, railType: 'stripe_connect' });
    if (!payout || payout.status !== 'completed') return; // already handled, or not one of ours
    try {
      await this.applyPayoutReversed(payout, 'reversed by Stripe', 'system', 'system');
    } catch (err) {
      if (err instanceof ConflictException) return; // a concurrent delivery/admin reversal already handled it
      throw err;
    }
  }

  /**
   * Admin-initiated reversal of an already-completed Stripe Connect payout —
   * for a discovered-fraud/chargeback-on-the-underlying-sale scenario. Calls
   * the real Stripe API to claw the money back from the connected account;
   * if the connected account no longer has enough balance to reverse
   * against, Stripe's own error surfaces to the admin unmodified rather than
   * silently pretending the reversal succeeded.
   */
  async adminReverseStripeConnectPayout(payoutId: string, adminId: string, reason: string): Promise<any> {
    const payout = await this.payoutModel.findById(payoutId);
    if (!payout) throw new NotFoundException('Payout not found');
    if (payout.railType !== 'stripe_connect' || payout.status !== 'completed') {
      throw new BadRequestException('Only a completed Stripe Connect payout can be reversed this way.');
    }
    if (!payout.stripeTransferId) throw new BadRequestException('This payout has no Stripe transfer to reverse.');

    await this.stripeConnectService.reverseTransfer(payout.stripeTransferId, `payout-reversal-${payout._id}`);
    await this.applyPayoutReversed(payout, reason || 'reversed by admin', adminId, 'admin');
    return payout;
  }

  async requestPayout(sellerId: string, storeId: string, dto: RequestPayoutDto) {
    await this.verifyStoreOwnership(sellerId, storeId);
    // Held until the business is verified (after its deadline) or while an admin hold is on — balances stay untouched.
    await this.sellerTrust?.assertPayoutAllowed(storeId);
    await this.ensureStripeConnectPayoutMethod(storeId, sellerId);

    const method = await this.methodModel.findById(dto.payoutMethodId);
    if (!method || method.storeId !== storeId) throw new NotFoundException('Payout method not found');
    if (method.status !== 'active') {
      throw new BadRequestException(
        method.status === 'pending_verification'
          ? (method.type === 'stripe_connect'
            ? 'Your Stripe Connect account is not fully set up yet — finish onboarding to enable automatic payouts.'
            : 'This payout method is still awaiting admin verification')
          : 'Payout method is not active',
      );
    }

    const currency = method.currency || 'USD';
    const minimum = await this.adminConfigService.getPayoutMinimum(currency);
    if (dto.amount < minimum) {
      throw new BadRequestException(`Minimum payout amount is ${currency} ${minimum.toFixed(2)}`);
    }

    const payout = await this.withTransaction((session) =>
      this.debitAndCreatePayout(session, storeId, sellerId, currency, dto.amount, method, dto.notes ?? null, 'seller_manual'),
    );

    if (payout.railType === 'stripe_connect') {
      await this.runStripeConnectTransfer(payout, method);
    } else {
      // A manual payout waits for an admin to process it — tell the admins (no amount here: admin screens are USD-only).
      const payoutStore: any = await this.storeModel.findById(storeId).select('name').lean().catch(() => null);
      this.notificationsService.notifyAdmins({
        type: NOTIFICATION_TYPES.ADMIN_PAYOUT_REQUEST,
        title: 'Payout request waiting',
        body: `${payoutStore?.name ?? 'A store'} requested a payout that needs to be processed.`,
        data: { storeId, link: '/admin/finance' },
      }).catch(() => {});
    }

    return payout;
  }

  /**
   * Weekly (configurable per-schedule via `frequency`/`dayOfWeek`/`dayOfMonth`)
   * auto-payout batch — invoked daily by SchedulerService so each schedule's
   * OWN `nextPayoutAt` (not the cron's cadence) decides when it's actually
   * due. For every due, enabled schedule: sweeps the store's full available
   * balance into a new payout request (same 'processing' status + admin
   * queue as a seller-initiated withdrawal — see `source: 'scheduled_auto'`
   * for how they're told apart) if it's at/above the greater of the
   * schedule's own minimum and the platform-wide floor, the store has an
   * active default payout method, and it doesn't already have one in flight.
   * One schedule's failure never aborts the batch for the rest.
   */
  async processScheduledPayouts(): Promise<{ schedulesChecked: number; payoutsCreated: number; totalAmount: number; skipped: number }> {
    const now = new Date();
    const dueSchedules = await this.scheduleModel.find({
      isEnabled: true,
      frequency: { $ne: 'manual' },
      nextPayoutAt: { $lte: now },
    }).lean();

    let payoutsCreated = 0;
    let totalAmount = 0;
    let skipped = 0;

    for (const schedule of dueSchedules as any[]) {
      try {
        // Ticks the schedule forward regardless of outcome — a cycle with
        // nothing (yet) to pay out still needs its next due date advanced.
        const nextDate = this.computeNextPayoutDate(schedule);
        await this.scheduleModel.updateOne({ _id: schedule._id }, { $set: { nextPayoutAt: nextDate } });

        // Keeps the schedule's own USD `stripe_connect` method current even
        // if the seller finished Connect onboarding after last setting up
        // this schedule — otherwise a schedule pointed at a stale/inactive
        // method would silently skip every single run.
        // A suspended/rejected/deleted store or a suspended/deleted seller is never paid out automatically.
        const [payStore, paySeller]: any[] = await Promise.all([
          this.db.repositories.storeModel.findById(schedule.storeId).select('status isDelete').lean(),
          this.db.repositories.sellerModel.findById(schedule.sellerId).select('status isDelete').lean(),
        ]);
        if (!payStore || payStore.isDelete || ['suspended', 'rejected'].includes(payStore.status)
          || !paySeller || paySeller.isDelete || ['suspended', 'deleted'].includes(paySeller.status)) { skipped++; continue; }
        // Seller trust: verification-limited or admin-held stores are skipped (the balance just waits).
        if (this.sellerTrust && await this.sellerTrust.getPayoutBlockReason(schedule.storeId, now)) { skipped++; continue; }

        await this.ensureStripeConnectPayoutMethod(schedule.storeId, schedule.sellerId);

        if (!schedule.defaultPayoutMethodId) { skipped++; continue; }

        const currency = schedule.currency || 'USD';
        const [method, balance, hasPendingPayout] = await Promise.all([
          this.methodModel.findById(schedule.defaultPayoutMethodId),
          this.getOrCreateBalance(schedule.storeId, schedule.sellerId, currency),
          this.payoutModel.exists({ storeId: schedule.storeId, currency, status: { $in: ['pending', 'processing'] } }),
        ]);

        if (!method || method.status !== 'active') { skipped++; continue; }
        if (hasPendingPayout) { skipped++; continue; }

        const platformMinimum = await this.adminConfigService.getPayoutMinimum(currency);
        const effectiveMinimum = Math.max(schedule.minimumAmount ?? 0, platformMinimum);
        if (balance.availableBalance < effectiveMinimum) { skipped++; continue; }

        const amount = balance.availableBalance;
        const payout = await this.withTransaction((session) =>
          this.debitAndCreatePayout(session, schedule.storeId, schedule.sellerId, currency, amount, method, 'Auto-generated by scheduled payout batch', 'scheduled_auto'),
        );

        payoutsCreated++;
        totalAmount = this.round(totalAmount + amount);

        if ((payout as any).railType === 'stripe_connect') {
          // Real end-to-end automation — no admin queue involved at all.
          await this.runStripeConnectTransfer(payout, method);
        } else {
          // Manual rail (JazzCash/Easypaisa/bank/PayPal) — Solvexo has no
          // API to actually send this money, so it lands in the existing
          // admin approve/reject queue exactly as before.
          this.notificationsService.notify({
            recipientId: schedule.sellerId,
            recipientRole: 'seller',
            storeId: schedule.storeId,
            type: NOTIFICATION_TYPES.PAYOUT_AUTO_INITIATED,
            title: 'Payout initiated',
            body: `We've automatically initiated a ${currency} ${amount.toFixed(2)} payout to your ${method.bankName || method.type} account, per your payout schedule.`,
            data: { payoutId: (payout as any)._id.toString(), storeId: schedule.storeId },
          }).catch(() => {});
        }
      } catch (err: any) {
        skipped++;
        console.error(`Scheduled payout failed for store ${schedule.storeId}:`, err?.message);
      }
    }

    return { schedulesChecked: dueSchedules.length, payoutsCreated, totalAmount, skipped };
  }

  async getPayouts(sellerId: string, storeId: string, query: any) {
    await this.verifyStoreOwnership(sellerId, storeId);

    const page  = Math.max(1, parseInt(query.page) || 1);
    const limit = Math.min(50, parseInt(query.limit) || 20);
    const skip  = (page - 1) * limit;

    const filter: any = { storeId };
    if (query.status) filter.status = query.status;
    if (query.currency) filter.currency = query.currency;

    const [rawPayouts, total] = await Promise.all([
      this.payoutModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.payoutModel.countDocuments(filter),
    ]);
    const payouts = (rawPayouts as any[]).map(this.normalizeRailType);
    return { payouts, total, page, limit, pages: Math.ceil(total / limit) };
  }

  async getPayoutById(sellerId: string, storeId: string, payoutId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const payout = await this.payoutModel.findOne({ _id: payoutId, storeId });
    if (!payout) throw new NotFoundException('Payout not found');
    return payout;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PAYOUT METHODS
  // ═══════════════════════════════════════════════════════════════════════════

  private readonly PKR_METHOD_TYPES = ['jazzcash', 'easypaisa'];

  /**
   * Soft ownership-sanity check — flags (never blocks) a payout method whose
   * declared account holder doesn't reasonably match the seller's registered
   * name, so an admin can review it before the first payout goes out.
   */
  private async checkAccountTitleMismatch(sellerId: string, storeId: string, accountHolder?: string | null) {
    if (!accountHolder) return { flagged: false, note: null as string | null };
    // Every name we know for this store: the account owner, the verified legal business name and the authorized contact.
    const names: (string | null | undefined)[] = [];
    try {
      const seller: any = await this.sellerModel.findById(sellerId).select('name').lean();
      names.push(seller?.name);
    } catch { /* a lookup failure only means one less name to compare with */ }
    try {
      const store: any = await this.storeModel.findById(storeId).select('+verification').lean();
      names.push(store?.verification?.legalBusinessName, store?.verification?.authorizedContact?.name);
    } catch { /* same */ }
    const { flagged, note } = checkAccountTitle(accountHolder, names);
    return { flagged, note };
  }

  async addPayoutMethod(sellerId: string, storeId: string, dto: AddPayoutMethodDto) {
    await this.verifyStoreOwnership(sellerId, storeId);

    const currency = dto.currency ?? (this.PKR_METHOD_TYPES.includes(dto.type) ? 'PKR' : 'USD');
    // "Default" is scoped per currency — a store can hold a USD wallet and a
    // PKR wallet at once, each needing its own default payout method, so
    // adding a store's first-ever PKR method (say) must not touch whichever
    // method is already the USD default.
    const isFirstForCurrency = !(await this.methodModel.exists({ storeId, currency }));
    const { flagged, note } = await this.checkAccountTitleMismatch(sellerId, storeId, dto.accountHolder);

    const method = await this.methodModel.create({
      storeId,
      sellerId,
      type: dto.type,
      currency,
      bankName: dto.bankName || null,
      accountHolder: dto.accountHolder || null,
      accountLast4: dto.accountNumber ? dto.accountNumber.slice(-4) : null,
      routingNumber: dto.routingNumber || null,
      externalAccountId: dto.externalAccountId || null,
      isDefault: dto.setAsDefault || isFirstForCurrency,
      accountTitleMismatchFlagged: flagged,
      accountTitleMismatchNote: note,
    });

    // If this is set as default, unset only the other methods IN THE SAME CURRENCY.
    if (method.isDefault) {
      await this.methodModel.updateMany(
        { storeId, currency, _id: { $ne: method._id } },
        { $set: { isDefault: false } },
      );
    }

    return method;
  }

  /** Admin-only — moves a payout method to 'active' (or back to 'inactive') after reviewing it. No live automated verification exists yet, so every new method starts 'pending_verification' and must pass through here before a seller can withdraw to it. */
  async adminVerifyPayoutMethod(storeId: string, methodId: string, adminId: string, approve: boolean, note?: string) {
    await this.verifyStoreExistsForAdmin(storeId);
    const method = await this.methodModel.findOne({ _id: methodId, storeId });
    if (!method) throw new NotFoundException('Payout method not found');

    method.status = approve ? 'active' : 'inactive';
    method.verifiedByAdminId = adminId;
    method.verifiedAt = new Date();
    if (note) method.accountTitleMismatchNote = note;
    await method.save();

    this.activityLogService.log({
      storeId,
      category: 'finance',
      action: approve ? 'payout_method_verified' : 'payout_method_rejected',
      description: `Payout method (${method.type}) ${approve ? 'verified and activated' : 'rejected'} by admin`,
      actorId: adminId,
      actorRole: 'admin',
      targetId: methodId,
      targetType: 'payout_method',
    });

    return method;
  }

  async getPayoutMethods(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    await this.ensureStripeConnectPayoutMethod(storeId, sellerId);
    return this.methodModel.find({ storeId }).sort({ isDefault: -1, createdAt: -1 }).lean();
  }

  async updatePayoutMethod(sellerId: string, storeId: string, methodId: string, dto: AddPayoutMethodDto) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const method = await this.methodModel.findOne({ _id: methodId, storeId });
    if (!method) throw new NotFoundException('Payout method not found');
    if (method.autoManaged) {
      throw new BadRequestException(
        'This payout method is managed automatically from your Stripe Connect account — disconnect Stripe (Settings -> Payments) to remove it instead.',
      );
    }

    // Any change to the actual destination invalidates a prior admin
    // verification — otherwise a seller could get a method verified once,
    // then quietly swap in a different account/routing number afterwards.
    const destinationChanged =
      (dto.bankName !== undefined && dto.bankName !== method.bankName) ||
      (!!dto.accountNumber && dto.accountNumber.slice(-4) !== method.accountLast4) ||
      (dto.routingNumber !== undefined && dto.routingNumber !== method.routingNumber) ||
      (dto.externalAccountId !== undefined && dto.externalAccountId !== method.externalAccountId);

    if (dto.bankName !== undefined)    method.bankName    = dto.bankName;
    if (dto.accountHolder !== undefined) method.accountHolder = dto.accountHolder;
    if (dto.accountNumber)             method.accountLast4 = dto.accountNumber.slice(-4);
    if (dto.routingNumber !== undefined) method.routingNumber = dto.routingNumber;
    if (dto.externalAccountId !== undefined) method.externalAccountId = dto.externalAccountId;
    if (dto.currency !== undefined)    method.currency = dto.currency;

    if (destinationChanged && method.status !== 'pending_verification') {
      method.status = 'pending_verification';
      method.verifiedByAdminId = null;
      method.verifiedAt = null;
    }

    if (dto.accountHolder !== undefined) {
      const { flagged, note } = await this.checkAccountTitleMismatch(sellerId, storeId, dto.accountHolder);
      method.accountTitleMismatchFlagged = flagged;
      method.accountTitleMismatchNote = note;
    }

    await method.save();
    return method;
  }

  async deletePayoutMethod(sellerId: string, storeId: string, methodId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const method = await this.methodModel.findOne({ _id: methodId, storeId });
    if (!method) throw new NotFoundException('Payout method not found');
    if (method.autoManaged) {
      throw new BadRequestException(
        'This payout method is managed automatically from your Stripe Connect account — disconnect Stripe (Settings -> Payments) to remove it instead.',
      );
    }
    if (method.isDefault) throw new BadRequestException('Cannot delete the default payout method — set another as default first');
    await method.deleteOne();
    return { deleted: true };
  }

  async setDefaultPayoutMethod(sellerId: string, storeId: string, methodId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const method = await this.methodModel.findOne({ _id: methodId, storeId });
    if (!method) throw new NotFoundException('Payout method not found');

    // Scoped to this method's own currency — setting a PKR method as default
    // must not clear the store's separate USD default.
    await this.methodModel.updateMany({ storeId, currency: method.currency }, { $set: { isDefault: false } });
    method.isDefault = true;
    await method.save();
    return { isDefault: true };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PAYOUT SCHEDULE
  // ═══════════════════════════════════════════════════════════════════════════

  /** The store's own currency — the default wallet whenever a caller doesn't name one. */
  private storeCurrency(store: any): string {
    return String(store?.baseCurrency || 'USD').toUpperCase();
  }

  async getPayoutSchedule(sellerId: string, storeId: string, currency?: string) {
    const store = await this.verifyStoreOwnership(sellerId, storeId);
    return this.getOrCreateSchedule(storeId, sellerId, currency || this.storeCurrency(store));
  }

  async updatePayoutSchedule(sellerId: string, storeId: string, dto: UpdatePayoutScheduleDto, ip?: string, userAgent?: string) {
    const store = await this.verifyStoreOwnership(sellerId, storeId);
    const currency = dto.currency ?? this.storeCurrency(store);
    const schedule = await this.getOrCreateSchedule(storeId, sellerId, currency);
    const oldFrequency = schedule.frequency;

    if (dto.frequency !== undefined) schedule.frequency = dto.frequency;
    if (dto.dayOfWeek !== undefined) schedule.dayOfWeek = dto.dayOfWeek;
    if (dto.dayOfMonth !== undefined) schedule.dayOfMonth = dto.dayOfMonth;
    if (dto.minimumAmount !== undefined) schedule.minimumAmount = dto.minimumAmount;
    if (dto.isEnabled !== undefined) schedule.isEnabled = dto.isEnabled;
    if (dto.defaultPayoutMethodId !== undefined) schedule.defaultPayoutMethodId = dto.defaultPayoutMethodId;

    // Recompute next payout date
    const nextDate = this.computeNextPayoutDate(schedule);
    if (nextDate) schedule.nextPayoutAt = nextDate;

    await schedule.save();

    this.activityLogService.log({
      storeId,
      category: 'finance',
      action: 'payout_schedule_changed',
      description: dto.frequency && dto.frequency !== oldFrequency
        ? `${oldFrequency} → ${dto.frequency} payout schedule`
        : 'Payout schedule updated',
      actorId: sellerId,
      actorRole: 'seller',
      targetType: 'payout_schedule',
      ip,
      userAgent,
    });

    return schedule;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // TAX REPORTS
  // ═══════════════════════════════════════════════════════════════════════════

  async getTaxReports(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    return this.taxModel.find({ storeId }).sort({ year: -1, period: 1 }).lean();
  }

  async generateTaxReport(sellerId: string, storeId: string, year: number, period: string, currency?: string) {
    const store: any = await this.verifyStoreOwnership(sellerId, storeId);
    // No wallet picked → the store's own currency (a PKR store must not get an empty USD report).
    currency = currency || String(store?.baseCurrency || 'USD').toUpperCase();

    const validPeriods = ['q1', 'q2', 'q3', 'q4', 'annual'];
    if (!validPeriods.includes(period)) throw new BadRequestException('Invalid period — use q1, q2, q3, q4, or annual');

    const { from, to } = this.getPeriodDateRange(year, period, resolveStoreTimeZone(store));
    const stats = await this.getPeriodStats(storeId, from, to, currency);
    const txCount = await this.txModel.countDocuments({ storeId, currency, status: 'completed', createdAt: { $gte: from, $lte: to } });

    const netRevenue = this.round(stats.sale - stats.fee - stats.refund);
    // Sales tax actually collected on the period's sales (field name kept for compatibility; no longer a flat guess).
    const estimatedTax = stats.tax;

    const report = await this.taxModel.findOneAndUpdate(
      { storeId, year, period, currency },
      {
        storeId, sellerId, year, period, currency,
        fromDate: from, toDate: to,
        totalRevenue: stats.sale,
        totalFees: stats.fee,
        totalRefunds: stats.refund,
        totalPayouts: stats.payout,
        netRevenue,
        estimatedTax,
        transactionCount: txCount,
        generatedAt: new Date(),
      },
      { upsert: true, new: true },
    );

    return report;
  }

  /** Real, downloadable tax-document PDF — closes the previously-dead
   *  `TaxReport.pdfUrl` field (the frontend's Finance tab already had a
   *  conditional "PDF" download link wired up for it, but `generateTaxReport`
   *  above never set it, so the button never actually appeared). Built
   *  on-demand from the already-computed report figures via the same
   *  `PdfReportBuilder` analytics' own PDF export uses — no persistent
   *  storage/upload needed, mirroring `AnalyticsService.exportPdf`'s
   *  stream-on-request pattern instead of `pdfUrl` itself, which is why this
   *  method returns a Buffer rather than ever writing to that field. Still
   *  an internal financial summary, not a certified government tax filing
   *  document (see this app's disclosed "no tax handling" boundary — no
   *  jurisdiction-specific form/1099-K/VAT-return logic exists here), stated
   *  explicitly on the document itself so it's never mistaken for one. */
  async buildTaxReportPdf(sellerId: string, storeId: string, reportId: string): Promise<Buffer> {
    await this.verifyStoreOwnership(sellerId, storeId);

    const report = await this.taxModel.findOne({ _id: reportId, storeId }).lean();
    if (!report) throw new NotFoundException('Tax report not found');

    const store = await this.storeModel.findOne({ _id: storeId }).select('name timezone country').lean();
    const periodLabel = report.period === 'annual' ? `Annual ${report.year}` : `${report.period.toUpperCase()} ${report.year}`;
    const fmt = (n: number) => amountFmt(n, report.currency);

    const pdf = await PdfReportBuilder.create(
      `${(store as any)?.name ?? 'Store'} — Tax Report`,
      `Period: ${periodLabel}  ·  ${periodDays(report.year, report.period)}  ·  Generated ${formatStoreDate(report.generatedAt ?? report.fromDate, store as any)}`,
    );

    pdf.addSectionHeading('Revenue Summary');
    pdf.addKeyValueGrid([
      { label: 'Total Revenue', value: fmt(report.totalRevenue) },
      { label: 'Total Fees', value: fmt(report.totalFees) },
      { label: 'Total Refunds', value: fmt(report.totalRefunds) },
      { label: 'Total Payouts', value: fmt(report.totalPayouts) },
      { label: 'Net Revenue', value: fmt(report.netRevenue) },
      { label: 'Transaction Count', value: String(report.transactionCount) },
    ]);

    pdf.addSectionHeading('Tax collected');
    pdf.addKeyValueGrid([
      { label: 'Sales tax collected from buyers', value: fmt(report.estimatedTax) },
    ]);
    pdf.addEmptyNote(
      'This is an internal financial summary generated from your store\'s own transaction records, not a certified '
      + 'government tax filing document. Tax collected is net of the tax refunded to buyers (for refunds recorded after '
      + 'refund tax tracking was added); earlier sales and refunds show no tax detail. Consult a tax professional for your actual '
      + 'filing obligations in your jurisdiction.',
    );

    return pdf.build();
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ANALYTICS
  // ═══════════════════════════════════════════════════════════════════════════

  async getAnalytics(sellerId: string, storeId: string, query: any) {
    const store = await this.verifyStoreOwnership(sellerId, storeId);

    const months = Math.min(12, parseInt(query.months) || 6);
    const currency = (query.currency as string) || this.storeCurrency(store);
    const now = new Date();
    // Months follow the STORE's time zone, like the dashboard above.
    const tz = resolveStoreTimeZone(store as any);
    const local = zonedParts(now, tz);

    // Build monthly revenue for last N months
    const monthlyData: Array<{ month: string; revenue: number; fees: number; refunds: number; net: number }> = [];
    for (let i = months - 1; i >= 0; i--) {
      const from = zonedMidnight(local.year, local.month - i, 1, tz);
      const to   = new Date(zonedMidnight(local.year, local.month - i + 1, 1, tz).getTime() - 1);
      const stats = await this.getPeriodStats(storeId, from, to, currency);
      monthlyData.push({
        month: new Date(Date.UTC(local.year, local.month - 1 - i, 1)).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }),
        revenue: stats.sale,
        fees: stats.fee,
        refunds: stats.refund,
        net: this.round(stats.sale - stats.fee - stats.refund),
      });
    }

    // Overall balance summary
    const balance = await this.getOrCreateBalance(storeId, sellerId, currency);

    // Payment type breakdown for current month
    const thisMonthStart = zonedMidnight(local.year, local.month, 1, tz);
    const thisMonthStats = await this.getPeriodStats(storeId, thisMonthStart, now, currency);

    return {
      currency,
      monthly: monthlyData,
      totals: {
        totalRevenue: balance.totalRevenue,
        totalFees: balance.totalFees,
        totalRefunds: balance.totalRefunds,
        totalPayouts: balance.totalPayouts,
        netRevenue: this.round(balance.totalRevenue - balance.totalFees - balance.totalRefunds),
      },
      currentMonth: thisMonthStats,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ADMIN — platform-wide drill-down + payout lifecycle management.
  // Admins act on any store, so these skip seller-ownership checks (existence
  // only, via `verifyStoreExistsForAdmin`) and skip storeId-scoping on ledger
  // queries where the admin explicitly wants a platform-wide view.
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * The seller "wallet inspector" for admins — a store can hold a balance
   * and payout schedule in more than one currency (USD from Stripe sales,
   * PKR from Pakistan manual-transfer sales — see SellerBalance.currency),
   * so this fetches every currency's document rather than just the USD one,
   * to avoid a PKR-only seller looking like they have zero balance.
   */
  async adminGetSellerFinancialDetails(storeId: string) {
    const store = await this.verifyStoreExistsForAdmin(storeId);

    const [balances, schedules, methods, recentPayouts, seller] = await Promise.all([
      this.balanceModel.find({ storeId }).lean(),
      this.scheduleModel.find({ storeId }).lean(),
      this.methodModel.find({ storeId }).sort({ isDefault: -1, createdAt: -1 }).lean(),
      this.payoutModel.find({ storeId }).sort({ createdAt: -1 }).limit(10).lean(),
      this.sellerModel.findById(store.sellerId).select('name email').lean(),
    ]);

    // A brand-new store has no balance doc yet in any currency — show a
    // zeroed USD placeholder rather than an empty array.
    const balanceRows = balances.length > 0 ? balances : [{
      currency: 'USD', availableBalance: 0, pendingBalance: 0,
      totalRevenue: 0, totalFees: 0, totalRefunds: 0, totalPayouts: 0,
      isFlaggedForReview: false, flaggedReason: null,
    }];

    return {
      store: { storeId, name: store.name, sellerId: store.sellerId },
      seller: seller ? { name: (seller as any).name, email: (seller as any).email } : null,
      balances: (balanceRows as any[]).map((b) => ({
        currency: b.currency,
        availableBalance: b.availableBalance,
        pendingBalance: b.pendingBalance,
        totalRevenue: b.totalRevenue,
        totalFees: b.totalFees,
        totalRefunds: b.totalRefunds,
        totalPayouts: b.totalPayouts,
        isFlaggedForReview: b.isFlaggedForReview ?? false,
        flaggedReason: b.flaggedReason ?? null,
      })),
      payoutSchedules: (schedules as any[]).map((s) => ({
        currency: s.currency,
        frequency: s.frequency,
        isEnabled: s.isEnabled,
        minimumAmount: s.minimumAmount,
        nextPayoutAt: s.nextPayoutAt,
      })),
      payoutMethods: methods,
      recentPayouts: (recentPayouts as any[]).map(this.normalizeRailType),
    };
  }

  async adminGetSellerTransactions(storeId: string, query: any) {
    await this.verifyStoreExistsForAdmin(storeId);
    const filter = this.buildTransactionFilter(query, { storeId });
    return this.queryTransactions(filter, query);
  }

  /**
   * Cross-store seller-level rollup for the admin Clients workspace's
   * Finance tab — sums every store's `SellerBalance` by currency (a seller
   * can hold balances in more than one currency per store, see
   * `SellerBalance`'s own comment) and lists the seller's most recent
   * payouts across every store they own. `SellerBalance`/`Payout` both
   * carry `sellerId` directly and it's indexed on both — this is exactly
   * one query per collection, never a per-store loop, so it costs the same
   * whether the seller owns 1 store or 50.
   */
  async adminGetSellerFinancialRollup(sellerId: string) {
    if (!isValidObjectId(sellerId)) throw new BadRequestException('A valid sellerId is required');
    const seller = await this.sellerModel.findById(sellerId).select('name email').lean();
    if (!seller) throw new NotFoundException('Seller not found');

    const [balances, recentPayouts] = await Promise.all([
      this.balanceModel.find({ sellerId }).lean(),
      this.payoutModel.find({ sellerId }).sort({ createdAt: -1 }).limit(10).lean(),
    ]);

    const byCurrency = new Map<string, {
      currency: string; availableBalance: number; pendingBalance: number;
      totalRevenue: number; totalFees: number; totalRefunds: number; totalPayouts: number;
    }>();
    for (const b of balances as any[]) {
      const row = byCurrency.get(b.currency) ?? {
        currency: b.currency, availableBalance: 0, pendingBalance: 0,
        totalRevenue: 0, totalFees: 0, totalRefunds: 0, totalPayouts: 0,
      };
      row.availableBalance += b.availableBalance;
      row.pendingBalance   += b.pendingBalance;
      row.totalRevenue     += b.totalRevenue;
      row.totalFees        += b.totalFees;
      row.totalRefunds     += b.totalRefunds;
      row.totalPayouts     += b.totalPayouts;
      byCurrency.set(b.currency, row);
    }

    return {
      seller: { name: (seller as any).name, email: (seller as any).email },
      balances: [...byCurrency.values()].map((r) => ({
        currency: r.currency,
        availableBalance: this.round(r.availableBalance),
        pendingBalance: this.round(r.pendingBalance),
        totalRevenue: this.round(r.totalRevenue),
        totalFees: this.round(r.totalFees),
        totalRefunds: this.round(r.totalRefunds),
        totalPayouts: this.round(r.totalPayouts),
      })),
      recentPayouts: (recentPayouts as any[]).map(this.normalizeRailType),
    };
  }

  /** Same shared `buildTransactionFilter`/`queryTransactions` pair every other transaction list uses, keyed by `sellerId` instead of `storeId` — a single indexed query across every store the seller owns, not a per-store loop. */
  async adminGetSellerTransactionsBySeller(sellerId: string, query: any) {
    if (!isValidObjectId(sellerId)) throw new BadRequestException('A valid sellerId is required');
    const seller = await this.sellerModel.findById(sellerId).select('_id').lean();
    if (!seller) throw new NotFoundException('Seller not found');
    const filter = this.buildTransactionFilter(query, { sellerId });
    return this.queryTransactions(filter, query);
  }

  /**
   * Admin-only refinement — `Transaction` doesn't carry a payment method
   * (only `Order.paymentType` does), so a `paymentMethodType` filter
   * (stripe / cash_on_delivery / manual_bank_transfer) resolves the matching
   * order ids first and constrains the ledger query to those.
   */
  private async applyPaymentMethodTypeFilter(filter: Record<string, any>, paymentMethodType?: string): Promise<Record<string, any>> {
    if (!paymentMethodType) return filter;
    const orders = await this.db.repositories.orderModel.find({ paymentType: paymentMethodType }).select('_id').lean();
    return { ...filter, referenceId: { $in: (orders as any[]).map((o) => o._id.toString()) }, referenceType: 'order' };
  }

  async adminGetPlatformTransactions(query: any) {
    const filter = await this.applyPaymentMethodTypeFilter(this.buildTransactionFilter(query), query.paymentMethodType);
    return this.queryTransactions(filter, query);
  }

  async adminExportTransactionsCsv(query: any): Promise<string> {
    const filter = await this.applyPaymentMethodTypeFilter(this.buildTransactionFilter(query), query.paymentMethodType);
    const txs = await this.txModel.find(filter).sort({ createdAt: -1 }).limit(5000).lean();
    return this.transactionsToCsv(txs);
  }

  async adminGetPayoutQueue(query: any) {
    const page  = Math.max(1, parseInt(query.page) || 1);
    const limit = Math.min(100, parseInt(query.limit) || 20);
    const skip  = (page - 1) * limit;

    const filter: Record<string, any> = {};
    if (query.status)   filter.status   = query.status;
    if (query.storeId)  filter.storeId  = query.storeId;
    if (query.sellerId) filter.sellerId = query.sellerId;

    const [rawPayouts, total, statusRows] = await Promise.all([
      this.payoutModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.payoutModel.countDocuments(filter),
      this.payoutModel.aggregate([{ $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amount' } } }]),
    ]);
    const payouts = (rawPayouts as any[]).map(this.normalizeRailType);

    const statusCounts: Record<string, { count: number; amount: number }> = {
      pending: { count: 0, amount: 0 }, processing: { count: 0, amount: 0 },
      completed: { count: 0, amount: 0 }, failed: { count: 0, amount: 0 },
      reversed: { count: 0, amount: 0 },
    };
    for (const row of statusRows) {
      if (statusCounts[row._id]) statusCounts[row._id] = { count: row.count, amount: this.round(row.amount) };
    }

    return { payouts, total, page, limit, pages: Math.ceil(total / limit), statusCounts };
  }

  /**
   * Marks a pending/processing MANUAL-rail payout as completed — JazzCash/
   * Easypaisa/plain bank wire/PayPal, the rails Solvexo has no API access
   * to actually move money on. This records that an admin has confirmed the
   * transfer was actually sent via their own bank/PayPal dashboard; it does
   * not itself move money. A `railType:'stripe_connect'` payout never
   * reaches this — it's already resolved synchronously by
   * `runStripeConnectTransfer` (completed or failed), so approving it here
   * would be meaningless (or, worse, could mark a payout "completed" that a
   * real Stripe transfer never actually made).
   */
  async adminApprovePayout(payoutId: string, adminId: string, ip?: string, userAgent?: string) {
    const payout = await this.payoutModel.findById(payoutId);
    if (!payout) throw new NotFoundException('Payout not found');
    if (payout.railType === 'stripe_connect') {
      throw new BadRequestException('This payout was processed automatically via Stripe Connect — manual approval does not apply.');
    }
    if (!['pending', 'processing'].includes(payout.status)) {
      throw new BadRequestException(`Cannot approve a payout with status "${payout.status}"`);
    }

    const oldStatus = payout.status;
    await this.claimPayoutStatus(payout, ['pending', 'processing'], 'completed', { processedAt: new Date() });

    this.activityLogService.log({
      storeId: payout.storeId,
      category: 'finance',
      action: 'payout_approved',
      description: `Payout of ${amountFmt(payout.amount, payout.currency || 'USD')} approved and marked completed`,
      actorId: adminId,
      actorRole: 'admin',
      targetId: payoutId,
      targetType: 'payout',
      ip, userAgent,
      metadata: buildDiffMetadata({ status: oldStatus }, { status: payout.status }, ['status']),
    });

    this.notificationsService.notify({
      recipientId: payout.sellerId,
      recipientRole: 'seller',
      storeId: payout.storeId,
      type: NOTIFICATION_TYPES.PAYOUT_COMPLETED,
      title: 'Payout completed',
      body: `Your ${payout.currency || 'USD'} ${payout.amount.toFixed(2)} payout has been sent.`,
      data: { payoutId },
    }).catch(() => {});

    return payout;
  }

  /** Rejects a pending/processing MANUAL-rail payout and returns the deducted funds to the seller's available balance via a reversing ledger entry (the original ledger history is never edited). Never applies to a `stripe_connect` payout — see `adminApprovePayout`'s comment. */
  async adminRejectPayout(payoutId: string, adminId: string, reason: string, ip?: string, userAgent?: string) {
    const payout = await this.payoutModel.findById(payoutId);
    if (!payout) throw new NotFoundException('Payout not found');
    if (payout.railType === 'stripe_connect') {
      throw new BadRequestException('This payout was processed automatically via Stripe Connect — manual rejection does not apply.');
    }
    if (!['pending', 'processing'].includes(payout.status)) {
      throw new BadRequestException(`Cannot reject a payout with status "${payout.status}"`);
    }

    const oldStatus = payout.status;
    await this.reverseLedgerForPayout(payout, 'failed', reason, `Payout rejected — funds returned (${reason})`);

    this.activityLogService.log({
      storeId: payout.storeId,
      category: 'finance',
      action: 'payout_rejected',
      description: `Payout of ${amountFmt(payout.amount, payout.currency || 'USD')} rejected — ${reason}`,
      actorId: adminId,
      actorRole: 'admin',
      targetId: payoutId,
      targetType: 'payout',
      ip, userAgent,
      metadata: buildDiffMetadata({ status: oldStatus }, { status: payout.status }, ['status']),
    });

    this.notificationsService.notify({
      recipientId: payout.sellerId,
      recipientRole: 'seller',
      storeId: payout.storeId,
      type: NOTIFICATION_TYPES.PAYOUT_REJECTED,
      title: 'Payout rejected',
      body: `Your ${payout.currency || 'USD'} ${payout.amount.toFixed(2)} payout was rejected (${reason}) — the funds have been returned to your available balance.`,
      data: { payoutId, reason },
    }).catch(() => {});

    return payout;
  }

  /**
   * Re-attempts a previously-failed payout — re-deducts the balance (the
   * failure already refunded it) and puts it back into `processing`. For a
   * `railType:'stripe_connect'` payout this genuinely re-runs the Stripe
   * Transfer call (a fresh idempotency key, since the payout's own _id
   * hasn't changed but the attempt has — see below), so a transient failure
   * (a momentary insufficient-platform-balance moment, a Stripe hiccup) can
   * actually resolve into a real completed payout without any manual
   * bank-transfer step. A manual-rail payout keeps its original behavior
   * unchanged — re-queued for an admin to actually send.
   */
  async adminRetryFailedPayout(payoutId: string, adminId: string, ip?: string, userAgent?: string) {
    const payout = await this.payoutModel.findById(payoutId);
    if (!payout) throw new NotFoundException('Payout not found');
    if (payout.status !== 'failed') throw new BadRequestException('Only failed payouts can be retried');

    const oldStatus = payout.status;
    const currency = payout.currency || 'USD';

    await this.withTransaction(async (session) => {
      // Claim failed → processing first: two simultaneous retries can no longer both debit the balance.
      await this.claimPayoutStatus(payout, ['failed'], 'processing', { failureReason: null, processedAt: null }, session);

      const balance = await this.getOrCreateBalance(payout.storeId, payout.sellerId, currency, session);
      if (payout.amount > balance.availableBalance) {
        throw new BadRequestException(
          `Cannot retry — available balance (${currency} ${balance.availableBalance.toFixed(2)}) is less than the payout amount (${currency} ${payout.amount.toFixed(2)})`,
        );
      }

      const balanceBefore = balance.availableBalance;
      balance.availableBalance = this.round(balance.availableBalance - payout.amount);
      balance.totalPayouts = this.round(balance.totalPayouts + payout.amount);
      await balance.save({ session });

      const tx = new this.txModel({
        storeId: payout.storeId,
        sellerId: payout.sellerId,
        currency,
        type: 'payout',
        amount: -payout.amount,
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description: `Payout retry — ${payout.payoutMethodSnapshot?.bankName || payout.payoutMethodSnapshot?.type || 'payout method'}`,
        referenceId: payoutId,
        referenceType: 'payout',
        status: 'completed',
        metadata: { retriedBy: adminId },
      });
      await tx.save({ session });
    });

    // Stripe Connect rail — actually re-run the money movement, no admin
    // hand-off. `runStripeConnectTransfer` uses `payout-transfer-<id>` as
    // its idempotency key regardless of attempt count — that's intentional:
    // if the FIRST attempt's Stripe call actually succeeded server-side but
    // the response was lost before we recorded it (a real, if rare, network
    // failure mode), replaying the same idempotency key returns Stripe's
    // original successful transfer instead of creating a second one.
    if (payout.railType === 'stripe_connect') {
      const method = await this.methodModel.findById(payout.payoutMethodId);
      if (!method) {
        const reason = 'Original Stripe Connect payout method no longer exists';
        await this.reverseLedgerForPayout(payout, 'failed', reason);
        return payout;
      }
      await this.runStripeConnectTransfer(payout, method);
      return payout;
    }

    this.activityLogService.log({
      storeId: payout.storeId,
      category: 'finance',
      action: 'payout_retried',
      description: `Payout of ${amountFmt(payout.amount, payout.currency || 'USD')} re-queued for processing`,
      actorId: adminId,
      actorRole: 'admin',
      targetId: payoutId,
      targetType: 'payout',
      ip, userAgent,
      metadata: buildDiffMetadata({ status: oldStatus }, { status: payout.status }, ['status']),
    });

    this.notificationsService.notify({
      recipientId: payout.sellerId,
      recipientRole: 'seller',
      storeId: payout.storeId,
      type: NOTIFICATION_TYPES.PAYOUT_RETRIED,
      title: 'Payout re-queued',
      body: `Your ${payout.currency || 'USD'} ${payout.amount.toFixed(2)} payout is being processed again.`,
      data: { payoutId },
    }).catch(() => {});

    return payout;
  }

  /** Admin-initiated off-cycle payout (corrections/manual reconciliation) — completed immediately, no approval step needed since an admin is the one creating it. */
  async adminCreateManualPayout(
    storeId: string, adminId: string,
    amount: number, payoutMethodId: string | undefined, notes: string | undefined,
    ip?: string, userAgent?: string,
    walletCurrency?: string,
  ) {
    const store = await this.verifyStoreExistsForAdmin(storeId);
    if (amount <= 0) throw new BadRequestException('Amount must be greater than zero');

    let methodSnapshot: { type: string; bankName: string | null; accountLast4?: string } = {
      type: 'manual', bankName: null, accountLast4: 'ADMIN',
    };
    let resolvedMethodId = 'admin-manual';
    // `amount` is denominated in `walletCurrency` (the store's own wallet);
    // defaults to USD for any pre-existing caller that doesn't pass it.
    let currency = walletCurrency ?? 'USD';
    if (payoutMethodId) {
      const method = await this.methodModel.findOne({ _id: payoutMethodId, storeId });
      if (!method) throw new NotFoundException('Payout method not found');
      methodSnapshot = { type: method.type, bankName: method.bankName, accountLast4: method.accountLast4 ?? undefined };
      resolvedMethodId = payoutMethodId;
      currency = method.currency || 'USD';
    }

    const payout = await this.withTransaction(async (session) => {
      const balance = await this.getOrCreateBalance(storeId, store.sellerId, currency, session);
      if (amount > balance.availableBalance) {
        throw new BadRequestException(`Insufficient balance — available: ${currency} ${balance.availableBalance.toFixed(2)}`);
      }

      const balanceBefore = balance.availableBalance;
      balance.availableBalance = this.round(balance.availableBalance - amount);
      balance.totalPayouts = this.round(balance.totalPayouts + amount);
      await balance.save({ session });

      const createdPayout = new this.payoutModel({
        storeId, sellerId: store.sellerId, amount, currency,
        payoutMethodId: resolvedMethodId,
        payoutMethodSnapshot: methodSnapshot,
        notes: notes || 'Manual payout issued by admin',
        status: 'completed',
        processedAt: new Date(),
      });
      await createdPayout.save({ session });

      const tx = new this.txModel({
        storeId, sellerId: store.sellerId, currency,
        type: 'payout',
        amount: -amount,
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description: notes || 'Manual payout (admin-initiated)',
        referenceId: (createdPayout as any)._id.toString(),
        referenceType: 'payout',
        status: 'completed',
        metadata: { manualByAdmin: adminId },
      });
      await tx.save({ session });

      return createdPayout;
    });

    this.activityLogService.log({
      storeId,
      category: 'finance',
      action: 'manual_payout_issued',
      description: `Admin issued a manual payout of ${amountFmt(amount, currency)}`,
      actorId: adminId,
      actorRole: 'admin',
      targetId: (payout as any)._id.toString(),
      targetType: 'payout',
      ip, userAgent,
    });

    return payout;
  }

  /**
   * Promotes sale transactions past the clearing window from `pendingBalance` to
   * `availableBalance` — previously `CLEARING_DAYS` was defined but nothing ever
   * acted on it, so pending balances never became payout-eligible. Idempotent:
   * once a transaction's status flips to `completed` it's excluded from the next run.
   * Invoked hourly by `SchedulerService` and exposed to admins as a manual trigger.
   */
  async processClearingBalances(): Promise<{ processed: number; totalAmount: number; byCurrency: { currency: string; amount: number }[] }> {
    // No single global cutoff — each sale's own `metadata.clearingDays`
    // (set at recordSale time via clearingDaysForRail) decides when IT
    // becomes eligible, since a card-funded sale must clear later than a
    // bank-transfer one. Fetches every still-pending sale and filters in
    // JS rather than in the query — clearingDays varies per row, so a
    // single Mongo date-range filter can't express it directly.
    const pendingSales = await this.txModel.find({ type: 'sale', status: 'pending' }).lean();
    const now = Date.now();

    let processed = 0;
    let totalAmount = 0;
    // `totalAmount` blends every currency (kept for backward compatibility)
    // — `byCurrency` is the correct figure to actually display, since PKR
    // and USD amounts cleared in the same run must never be summed together.
    const totalsByCurrency = new Map<string, number>();

    for (const tx of pendingSales as any[]) {
      const clearingDays = tx.metadata?.clearingDays ?? CLEARING_DAYS;
      const eligibleAt = new Date(tx.createdAt).getTime() + clearingDays * 24 * 60 * 60 * 1000;
      if (eligibleAt > now) continue; // not yet past its own clearing window

      const netAmount = tx.metadata?.netAmount ?? 0;
      const currency = tx.currency || 'USD';
      await this.withTransaction(async (session) => {
        if (netAmount > 0) {
          const balance = await this.getOrCreateBalance(tx.storeId, tx.sellerId, currency, session);
          balance.pendingBalance = this.round(Math.max(0, balance.pendingBalance - netAmount));
          balance.availableBalance = this.round(balance.availableBalance + netAmount);
          this.reevaluateDebtFlag(balance);
          await balance.save({ session });
          totalAmount = this.round(totalAmount + netAmount);
          totalsByCurrency.set(currency, this.round((totalsByCurrency.get(currency) ?? 0) + netAmount));
        }
        await this.txModel.updateOne({ _id: tx._id }, { $set: { status: 'completed' } }, { session });
      });
      processed += 1;
    }

    const byCurrency = [...totalsByCurrency.entries()].map(([currency, amount]) => ({ currency, amount }));
    return { processed, totalAmount, byCurrency };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // INTERNAL — called by other modules (OrdersService, etc.)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * The gift card part of an order's sale and the fee rate on it. Charged only when the store takes payments through a
   * third-party gateway (its own Safepay, PayFast, PayPal…) or this order used one; a store with only COD / bank transfer
   * / Solvexo card payments pays nothing. Till (POS) sales are exempt.
   */
  private async giftCardFeeFor(storeId: string, orderId: string, paymentMethodType: string): Promise<{ base: number; rate: number }> {
    const none = { base: 0, rate: 0 };
    if (paymentMethodType === 'pos' || !/^[a-f0-9]{24}$/i.test(String(orderId))) return none;
    const order: any = await this.db.repositories.orderModel?.findById?.(orderId)?.select?.('sellerOrders')?.lean?.();
    const base = giftCardPaidSettlement(order?.sellerOrders?.find((so: any) => String(so.storeId) === String(storeId)));
    if (!(base > 0)) return none;
    if (classifyPaymentRail(paymentMethodType) !== 'third_party') {
      const rows: any[] = (await this.db.repositories.storeIntegrationModel
        ?.find?.({ storeId, type: 'payment', isEnabledForCheckout: true })?.select?.('provider')?.lean?.()) ?? [];
      if (!rows.some((r) => classifyPaymentRail(r.provider) === 'third_party')) return none;
    }
    const { rate } = await this.commissionRulesService.resolveRate(storeId);
    return { base, rate };
  }

  /**
   * Record a completed sale and deduct platform + processing fees.
   * Call this from OrdersService when an order is marked as completed.
   *
   * The platform-fee rate is now resolved per-store from the store's
   * PlatformPlan (`transactionFeeRate`) instead of the flat `PLATFORM_FEE_RATE`
   * constant — this is the single biggest financial incentive to upgrade a
   * platform tier (3% → 1% → 0.5% → 0%). `PLATFORM_FEE_RATE` remains as the
   * fallback for a store with no platform-plan record yet (pre-launch stores).
   */
  /**
   * `platformSponsoredUSD` (default 0) is the portion of `saleAmount` that
   * came from a `sponsorType: 'platform'` campaign discount — the caller
   * (OrdersService) has already folded it INTO `saleAmount` so the seller is
   * credited as if that discount never happened; this param only controls
   * the extra audit-trail entry and the `campaignId`'s running subsidy
   * total below, it does not change the balance math itself.
   */
  /**
   * `paymentMethodType` ('stripe' | 'cash_on_delivery' | 'manual_bank_transfer')
   * gates the card-processing-fee component: it models Stripe's real 2.9%+$0.30
   * card-network fee, which is only ever actually incurred on a Stripe sale —
   * charging it on a COD or manual-bank-transfer sale would deduct a cost the
   * platform never paid. Defaults to 'stripe' only as a defensive fallback for
   * a caller that doesn't pass it; every real call site always does.
   */
  async recordSale(
    storeId: string, sellerId: string, orderId: string, saleAmount: number, description: string,
    platformSponsoredUSD = 0, campaignId?: string | null, currency = 'USD', paymentMethodType = 'stripe',
    settledViaConnect = false,
    taxCollected = 0,
    /** True when recorded at order placement (not at completion) — reconciliation uses it to know which orders to expect. */
    recordedAtPlacement = false,
    /** Stripe application fee on a Connect charge, in the seller's settlement currency — recorded as an informational fee row. */
    connectFee = 0,
    /** Part of `saleAmount` paid with a gift card / store credit (direct sales only): it is a sale, but no gateway/card fee applies to it. */
    giftCreditShare = 0,
  ) {
    // `settledViaConnect`: the card payment already landed in the seller's OWN Stripe account (destination charge).
    // The sale is recorded so revenue, reports and tax figures are complete, but nothing is credited or debited
    // here and no fee is billed again — the card-network cost (and any custom commission) was already taken as the
    // charge's `application_fee`.
    // Who actually HOLDS the buyer's money decides whether the seller's
    // withdrawable balance may be credited:
    //  - 'solvexo_card' (the platform's own Stripe, no Connect): the platform
    //    collected the funds, so the net sale is credited (pending → available).
    //  - 'manual' (COD / bank transfer / cash) and 'third_party' (the seller's
    //    OWN connected gateway, e.g. Safepay): the buyer paid the seller
    //    DIRECTLY — the platform never held that money. Crediting it would let
    //    the seller withdraw cash the platform never received (and, for a
    //    seller gateway, be paid twice). Those sales are recorded for the
    //    ledger/history but credit nothing; the plan's third-party transaction
    //    fee (if any) ACCRUES on the fee ledger row and is collected on the
    //    seller's monthly platform bill (Shopify bills it on the merchant's
    //    invoice — it is NOT taken out of a sales balance); only the
    //    platform-sponsored discount (which the platform genuinely owes the
    //    seller) is credited.
    // Sales history brought over from Shopify was paid and settled there: never credited, billed or charged a fee here.
    if (/^[a-f0-9]{24}$/i.test(String(orderId)) && await this.db.repositories.orderModel?.exists({ _id: orderId, importedFrom: { $ne: null } })) return;
    const platformHoldsFunds = !settledViaConnect && classifyPaymentRail(paymentMethodType) === 'solvexo_card';
    const chargesProcessingFee = !settledViaConnect && paymentMethodType === 'stripe';
    // Shopify-style: the plan's transaction fee applies only to third-party gateways — card sales through
    // Solvexo Payments and manual payments (COD / bank transfer) carry no commission (a custom per-seller
    // override still applies everywhere). See commission-rules/payment-rail.ts.
    const { rate: platformFeeRate, source: feeRateSource } = settledViaConnect
      ? { rate: 0, source: 'settled_via_connect' as const }
      : rateForPaymentRail(await this.commissionRulesService.resolveRate(storeId), paymentMethodType);
    const feeBase       = Math.max(0, saleAmount - Math.max(0, giftCreditShare));
    // Shopify: what a buyer pays with a gift card still carries the plan's third-party fee when the store takes payments
    // through its own gateway (no gateway charged anything on that part, and no fee was taken when the card was sold).
    const giftCardFee   = platformHoldsFunds ? { base: 0, rate: 0 } : await this.giftCardFeeFor(storeId, orderId, paymentMethodType);
    const platformFee   = this.round(this.round(feeBase * platformFeeRate) + this.round(giftCardFee.base * giftCardFee.rate));
    const processingFee = chargesProcessingFee ? this.round(feeBase * PAYMENT_PROCESSING_RATE + PAYMENT_PROCESSING_FIXED) : 0;
    const netAmount     = this.round(saleAmount - platformFee - processingFee);

    await this.withTransaction(async (session) => {
      // Idempotency: exactly one sale credit per (store, order). A double
      // click, a retried request or the completed→delivered→completed status
      // dance must never credit the same order twice.
      const alreadyRecorded = await this.txModel.exists({ storeId, referenceId: orderId, referenceType: 'order', type: 'sale' }).session(session);
      if (alreadyRecorded) return;

      const balance = await this.getOrCreateBalance(storeId, sellerId, currency, session);
      const balanceBefore = balance.availableBalance;

      // Amount that actually becomes the seller's (pending) money.
      const heldCredit = platformHoldsFunds ? netAmount : Math.max(0, this.round(platformSponsoredUSD));
      balance.pendingBalance  = this.round(balance.pendingBalance + heldCredit);
      balance.totalRevenue    = this.round(balance.totalRevenue + saleAmount);
      balance.totalFees       = this.round(balance.totalFees + platformFee + processingFee + (settledViaConnect ? Math.max(0, connectFee) : 0));
      // A credit can pay down a prior debt (see recordRefund) — re-check
      // whether the balance has climbed back to non-negative.
      this.reevaluateDebtFlag(balance);
      await balance.save({ session });

      // Ledger: sale entry
      const saleTx = new this.txModel({
        storeId, sellerId, currency,
        type: 'sale',
        amount: saleAmount,
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description: description || `Sale — Order #${orderId}`,
        referenceId: orderId,
        referenceType: 'order',
        // Only money the platform actually holds clears into the available
        // balance later; an informational direct-settled entry is final.
        status: heldCredit > 0 ? 'pending' : 'completed',
        metadata: {
          platformFee, processingFee, netAmount: heldCredit, clearingDays: clearingDaysForRail(paymentMethodType),
          feeRate: platformFeeRate, feeRateSource,
          settledDirectly: !platformHoldsFunds, paymentRail: classifyPaymentRail(paymentMethodType),
          ...(settledViaConnect ? { settledViaConnect: true } : {}),
          ...(recordedAtPlacement ? { recordedAt: 'placement' } : {}),
          ...(giftCreditShare > 0 ? { giftCreditShare: this.round(giftCreditShare) } : {}),
          ...(giftCardFee.base * giftCardFee.rate > 0 ? { giftCardFeeBase: giftCardFee.base, giftCardFeeRate: giftCardFee.rate } : {}),
          // Sales tax inside `saleAmount` (same currency) — what the seller owes the tax authority, never an estimate.
          ...(taxCollected > 0 ? { taxCollected: this.round(taxCollected) } : {}),
        },
      });
      await saleTx.save({ session });

      // Ledger: fee entry — a Connect sale has no ledger fee (it was an application_fee on the charge), except the
      // gift card part of it, which that charge never included.
      const feeTx = settledViaConnect && platformFee <= 0 ? null : new this.txModel({
        storeId, sellerId, currency,
        type: 'fee',
        amount: -(platformFee + processingFee),
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description: chargesProcessingFee
          ? `Platform Fee (${(platformFeeRate * 100).toFixed(1)}%) + Card Processing — Order #${orderId}`
          : giftCardFee.base * giftCardFee.rate > 0
            ? `Platform Fee (incl. gift card payment at ${(giftCardFee.rate * 100).toFixed(1)}%) — Order #${orderId}`
            : `Platform Fee (${(platformFeeRate * 100).toFixed(1)}%) — Order #${orderId}`,
        referenceId: orderId,
        referenceType: 'order',
        status: 'completed',
        metadata: {
          platformFee, processingFee, paymentMethodType,
          // Direct-settled sale with a fee owed: waits to be collected by the
          // monthly transaction-fee bill (TransactionFeeBillingService).
          ...(!platformHoldsFunds && platformFee > 0 ? { billing: { status: 'pending_invoice' } } : {}),
        },
      });
      if (feeTx) await feeTx.save({ session });

      // Connect card sale: the card cost was taken as the charge's application_fee (the platform never holds the money).
      // Shown to the seller as an informational fee row (no balance movement) so "fees" matches what they really paid.
      if (settledViaConnect && connectFee > 0) {
        await new this.txModel({
          storeId, sellerId, currency,
          type: 'fee',
          amount: -this.round(connectFee),
          balanceBefore,
          balanceAfter: balance.availableBalance,
          description: `Card processing fee — Order #${orderId}`,
          referenceId: orderId,
          referenceType: 'order',
          status: 'completed',
          metadata: { applicationFee: true, settledViaConnect: true, originalFee: this.round(connectFee), paymentMethodType },
        }).save({ session });
      }

      // Ledger: platform-subsidy audit entry — informational only, doesn't move
      // the balance again (already folded into `saleAmount`/netAmount above);
      // it exists purely so the seller's transaction history and the admin
      // finance dashboard can both explain why this sale paid out more than
      // the buyer's checkout total for that store.
      if (platformSponsoredUSD > 0) {
        const subsidyTx = new this.txModel({
          storeId, sellerId, currency,
          type: 'platform_subsidy',
          amount: platformSponsoredUSD,
          balanceBefore: balance.availableBalance,
          balanceAfter: balance.availableBalance,
          description: `Platform-sponsored sale discount — Order #${orderId}`,
          referenceId: orderId,
          referenceType: 'order',
          status: 'completed',
          metadata: { campaignId: campaignId ?? null },
        });
        await subsidyTx.save({ session });

        if (campaignId) {
          await this.db.repositories.campaignModel.findByIdAndUpdate(
            campaignId,
            { $inc: { totalPlatformSubsidyUSD: platformSponsoredUSD } },
            { session },
          );
        }
      }
    });
  }

  /**
   * Records revenue from the Bookings module — a paid appointment or a
   * package purchase. Same ledger shape as `recordSale` (pending → available after
   * CLEARING_DAYS via the same clearing cron). There is no platform-commission split
   * here — the full `amountUSD` is credited to the seller (no `fee` ledger row).
   */
  async recordBookingRevenue(
    storeId: string, sellerId: string, amountUSD: number, referenceId: string,
    referenceType: 'booking' | 'package_purchase', description: string,
  ) {
    await this.withTransaction(async (session) => {
      const balance = await this.getOrCreateBalance(storeId, sellerId, 'USD', session);
      const balanceBefore = balance.availableBalance;

      balance.pendingBalance = this.round(balance.pendingBalance + amountUSD);
      balance.totalRevenue   = this.round(balance.totalRevenue + amountUSD);
      this.reevaluateDebtFlag(balance);
      await balance.save({ session });

      const saleTx = new this.txModel({
        storeId, sellerId, currency: 'USD',
        type: 'sale',
        amount: this.round(amountUSD),
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description,
        referenceId,
        referenceType,
        status: 'pending',
        metadata: { clearingDays: CLEARING_DAYS, revenueType: referenceType },
      });
      await saleTx.save({ session });
    });
  }

  /**
   * Stripe returns a Connect charge's application fee in proportion to what is refunded (refund_application_fee). An order
   * edit that refunds the difference to the card does the same, without a ledger refund row (the sale amount itself shrinks —
   * see syncDirectSale) — so the informational card-fee row follows. `saleAmountBefore` is the sale amount BEFORE the edit.
   */
  async reverseConnectCardFee(storeId: string, orderId: string, refundAmount: number, saleAmountBefore: number): Promise<void> {
    if (!(refundAmount > 0) || !(saleAmountBefore > 0)) return;
    const feeRow: any = await this.txModel.findOne({ storeId, referenceId: orderId, referenceType: 'order', type: 'fee', 'metadata.applicationFee': true }).lean();
    if (!feeRow?.metadata?.applicationFee) return;
    const original = Number(feeRow.metadata.originalFee ?? Math.abs(feeRow.amount));
    const give = Math.min(Math.abs(feeRow.amount), this.round((original * refundAmount) / saleAmountBefore));
    if (!(give > 0)) return;
    await this.withTransaction(async (session) => {
      await this.txModel.updateOne(
        { _id: feeRow._id },
        { $set: { amount: -this.round(Math.abs(feeRow.amount) - give), 'metadata.refundedFee': this.round(Number(feeRow.metadata.refundedFee ?? 0) + give) } },
        { session },
      );
      const balance = await this.getOrCreateBalance(storeId, feeRow.sellerId, feeRow.currency, session);
      balance.totalFees = this.round(balance.totalFees - give);
      await balance.save({ session });
    });
  }

  /** The part of `amount` that is sales tax, in the same proportion the sale row collected it (0 when the sale had none). */
  private taxShareOf(saleTx: any, amount: number): number {
    const tax = Number(saleTx?.metadata?.taxCollected ?? 0);
    const total = Number(saleTx?.amount ?? 0);
    if (!(tax > 0) || !(total > 0)) return 0;
    return this.round(Math.min(tax, (amount * tax) / total));
  }

  /**
   * A directly-settled sale (see recordRefund) is recorded the moment the order is placed. If the order is then edited
   * (items removed / quantity changed / added on an unpaid COD), the informational sale row follows the new amount,
   * so revenue, tax and the not-yet-invoiced transaction fee always match the order. No-op for a platform-held sale
   * (its balance credit is never rewritten) or when nothing was recorded.
   */
  async syncDirectSale(storeId: string, orderId: string, newAmount: number, newTax: number, newGiftCreditShare = 0): Promise<void> {
    await this.withTransaction(async (session) => {
      const saleTx: any = await this.txModel.findOne({ storeId, referenceId: orderId, referenceType: 'order', type: 'sale' }).session(session);
      if (!saleTx || !saleTx.metadata?.settledDirectly) return;
      const delta = this.round(newAmount - saleTx.amount);
      if (Math.abs(delta) < 0.005) return;

      const balance = await this.getOrCreateBalance(storeId, saleTx.sellerId, saleTx.currency, session);
      balance.totalRevenue = this.round(balance.totalRevenue + delta);

      const feeTx: any = await this.txModel.findOne({ storeId, referenceId: orderId, referenceType: 'order', type: 'fee' }).session(session);
      const rate = Number(saleTx.metadata?.feeRate ?? 0);
      if (feeTx && feeTx.metadata?.billing?.status === 'pending_invoice' && rate > 0) {
        const newFee = this.round(Math.max(0, newAmount - Math.max(0, newGiftCreditShare)) * rate);
        const oldFee = Math.abs(feeTx.amount);
        feeTx.amount = -newFee;
        feeTx.set('metadata.platformFee', newFee);
        await feeTx.save({ session });
        balance.totalFees = this.round(balance.totalFees + (newFee - oldFee));
        saleTx.set('metadata.platformFee', newFee);
      }
      await balance.save({ session });

      saleTx.amount = this.round(newAmount);
      saleTx.set('metadata.taxCollected', newTax > 0 ? this.round(newTax) : 0);
      saleTx.set('metadata.giftCreditShare', newGiftCreditShare > 0 ? this.round(newGiftCreditShare) : 0);
      await saleTx.save({ session });
    });
  }

  /**
   * Record a refund — reverses the net sale amount from available or pending
   * balance. Call this from OrdersService when a refund is issued, or from
   * the Stripe webhook handler on `charge.refunded`/`charge.dispute.created`.
   * Platform commission already taken at sale time is NOT refunded (the
   * seller absorbs the full refund amount) — if the refund exceeds what's
   * still held (seller already withdrew it), the excess drives the balance
   * negative and flags the seller account for admin review rather than
   * silently failing or being ignored (see `reevaluateDebtFlag`).
   */
  async recordRefund(
    storeId: string, sellerId: string, referenceId: string, refundAmount: number,
    actorId?: string, actorRole?: string,
    opts?: { referenceType?: 'order' | 'subscription_invoice' | 'platform_plan_invoice'; description?: string; targetType?: string; currency?: string },
  ) {
    const referenceType = opts?.referenceType ?? 'order';
    const currency = opts?.currency ?? 'USD';
    let taxRefundedPlatform = 0;

    // An ORDER refund may only claw back money the seller was actually
    // credited. Without this, cancelling/refunding a paid order whose sale was
    // never credited (still pre-shipment, Connect-settled, or settled directly
    // via COD/bank transfer/the seller's own gateway) pushed the balance
    // negative and flagged the seller as in debt for money they never got.
    if (referenceType === 'order') {
      const saleTx: any = await this.txModel.findOne({ storeId, referenceId, referenceType: 'order', type: 'sale' }).lean();
      if (!saleTx) {
        const current = await this.getOrCreateBalance(storeId, sellerId, currency);
        return { balanceAfter: current.availableBalance, skipped: 'no_sale_credited' as const };
      }
      // Never refund more than was credited for this order, cumulatively.
      const prior: any[] = await this.txModel.find({ storeId, referenceId, referenceType: 'order', type: 'refund' }).select('amount').lean();
      const alreadyRefunded = prior.reduce((sum, t) => sum + Math.abs(t.amount ?? 0), 0);
      const remaining = this.round((saleTx.amount ?? 0) - alreadyRefunded);
      if (remaining <= 0.005) {
        const current = await this.getOrCreateBalance(storeId, sellerId, currency);
        return { balanceAfter: current.availableBalance, skipped: 'already_fully_refunded' as const };
      }
      refundAmount = Math.min(refundAmount, remaining);
      taxRefundedPlatform = this.taxShareOf(saleTx, refundAmount);

      // A sale the seller was paid for DIRECTLY (Connect card, COD, bank transfer, own gateway) never touched the
      // platform balance, so its refund must not either — but it IS recorded, so revenue, refunds and tax reports
      // match what really happened. Informational row: no balance movement, no debt flag.
      if (saleTx.metadata?.settledDirectly) {
        const taxRefunded = this.taxShareOf(saleTx, refundAmount);
        // Connect refunds pass refund_application_fee, so Stripe gives the card fee back in proportion to the refund.
        let feeReversal: { id: any; give: number; newAmount: number; refundedFee: number } | null = null;
        if (saleTx.metadata?.settledViaConnect && saleTx.amount > 0) {
          const feeRow: any = await this.txModel.findOne({ storeId, referenceId, referenceType: 'order', type: 'fee', 'metadata.applicationFee': true }).lean();
          if (feeRow?.metadata?.applicationFee) {
            const original = Number(feeRow.metadata.originalFee ?? Math.abs(feeRow.amount));
            const give = Math.min(Math.abs(feeRow.amount), this.round((original * refundAmount) / saleTx.amount));
            if (give > 0) {
              feeReversal = {
                id: feeRow._id, give,
                newAmount: -this.round(Math.abs(feeRow.amount) - give),
                refundedFee: this.round(Number(feeRow.metadata.refundedFee ?? 0) + give),
              };
            }
          }
        }
        const balanceAfter = await this.withTransaction(async (session) => {
          const balance = await this.getOrCreateBalance(storeId, sellerId, currency, session);
          balance.totalRefunds = this.round(balance.totalRefunds + refundAmount);
          if (feeReversal) {
            await this.txModel.updateOne({ _id: feeReversal.id }, { $set: { amount: feeReversal.newAmount, 'metadata.refundedFee': feeReversal.refundedFee } }, { session });
            balance.totalFees = this.round(balance.totalFees - feeReversal.give);
          }
          await balance.save({ session });
          await new this.txModel({
            storeId, sellerId, currency,
            type: 'refund',
            amount: -refundAmount,
            balanceBefore: balance.availableBalance,
            balanceAfter: balance.availableBalance,
            description: opts?.description ?? `Refund — Order #${referenceId}`,
            referenceId,
            referenceType,
            status: 'completed',
            metadata: { settledDirectly: true, ...(taxRefunded > 0 ? { taxRefunded } : {}) },
          }).save({ session });
          return balance.availableBalance;
        });
        this.activityLogService.log({
          storeId, category: 'finance', action: 'refund_issued',
          description: opts?.description ?? `Order #${referenceId} — ${refundAmount.toFixed(2)} ${currency} refunded (settled directly)`,
          actorId: actorId ?? sellerId, actorRole: actorRole ?? 'seller', targetId: referenceId, targetType: opts?.targetType ?? 'order',
        });
        return { balanceAfter };
      }
    }

    const { balanceAfter, justFlagged } = await this.withTransaction(async (session) => {
      const balance = await this.getOrCreateBalance(storeId, sellerId, currency, session);
      const balanceBefore = balance.availableBalance;

      // Deduct from available first, then pending if not enough — allowed to
      // go negative (that negative number IS the seller's debt against
      // future earnings, see class doc comment above).
      if (balance.availableBalance >= refundAmount) {
        balance.availableBalance = this.round(balance.availableBalance - refundAmount);
      } else {
        const fromAvailable = balance.availableBalance;
        balance.availableBalance = 0;
        balance.pendingBalance   = this.round(balance.pendingBalance - (refundAmount - fromAvailable));
      }
      balance.totalRefunds = this.round(balance.totalRefunds + refundAmount);

      const { justFlagged } = this.reevaluateDebtFlag(
        balance,
        `Refund of ${refundAmount.toFixed(2)} ${currency} on order #${referenceId} exceeded the seller's held balance — funds were likely already paid out`,
      );
      await balance.save({ session });

      const tx = new this.txModel({
        storeId, sellerId, currency,
        type: 'refund',
        amount: -refundAmount,
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description: opts?.description ?? `Refund — Order #${referenceId}`,
        referenceId,
        referenceType,
        status: 'completed',
        // Platform-held sale refund: remember the tax part so tax reports can net it out.
        ...(taxRefundedPlatform > 0 ? { metadata: { taxRefunded: taxRefundedPlatform } } : {}),
      });
      await tx.save({ session });

      return { balanceAfter: balance.availableBalance, justFlagged };
    });

    this.activityLogService.log({
      storeId,
      category: 'finance',
      action: 'refund_issued',
      description: opts?.description ?? `Order #${referenceId} — ${refundAmount.toFixed(2)} ${currency} refunded`,
      actorId: actorId ?? sellerId,
      actorRole: actorRole ?? 'seller',
      targetId: referenceId,
      targetType: opts?.targetType ?? 'order',
    });

    if (justFlagged) {
      this.activityLogService.log({
        storeId,
        category: 'finance',
        action: 'seller_balance_negative',
        description: `Store ${storeId}'s balance went negative after refunding order #${referenceId} — the seller had likely already withdrawn these funds. Flagged for admin review.`,
        actorId: actorId ?? sellerId,
        actorRole: actorRole ?? 'seller',
        targetId: storeId,
        targetType: 'seller_balance',
        isSecurityAlert: true,
      });
    }

    return { balanceAfter };
  }
}
