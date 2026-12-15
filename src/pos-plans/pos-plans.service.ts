/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PlatformTaxService } from '@/platform-tax/platform-tax.service';
import { toStripeAmount } from '@/common/stripe-amount.util';
import { DatabaseService } from '../database/databaseservice';
import { PaymentGatewayService } from '../subscriptions/payment-gateway/payment-gateway.service';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { CreateCheckoutSessionDto } from './dto/create-checkout-session.dto';
import { isPosEntitlementEnforced, storeHasPosPlan } from '../pos/guards/pos-entitlement.guard';
import { EntitlementsService } from '../platform-plans/entitlements.service';

const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class PosPlansService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly paymentGatewayService: PaymentGatewayService,
    @Optional() private readonly platformTax?: PlatformTaxService,
  ) {}

  private get r() {
    return this.databaseService.repositories;
  }

  /** Active plans only — seller-facing catalog, admin-authored and entirely dynamic. */
  async getActivePlans() {
    const plans = await this.r.posPlanModel.find({ isActive: true }).sort({ price: 1 });
    return {
      success: true,
      data: plans.map((p) => ({
        id: String(p._id),
        name: p.name,
        price: p.price,
        currency: p.currency,
        durationInDays: p.durationInDays,
        description: p.description,
        maxRegisters: (p as any).maxRegisters ?? null,
        maxEmployees: (p as any).maxEmployees ?? null,
        maxLocations: (p as any).maxLocations ?? null,
      })),
    };
  }

  /**
   * Current status = the most recent PosPurchase for this store, with
   * `active`/`expired` derived from `expiresAt` vs now on every read — never
   * stored, so it can't drift out of sync with `expiresAt`.
   */
  async getStatus(storeId: string, sellerId: string) {
    await verifyStoreOwnershipOrForbidden(this.r.storeModel, storeId, sellerId);

    // POS is part of the store's PLATFORM plan (Grow and up): active while the plan includes it, nothing to buy and no expiry date of its own.
    const enforced = isPosEntitlementEnforced();
    if (!(await storeHasPosPlan(this.databaseService, storeId))) {
      return { success: true, data: { status: 'none', enforced } };
    }
    const current = await new EntitlementsService(this.databaseService).getActivePlanForStore(storeId);
    return {
      success: true,
      data: {
        status: 'active',
        // Whether the backend is actually blocking selling for a store whose plan has no POS
        // (POS_ENTITLEMENT_ENFORCED). Lets the app mirror the server instead of inventing a rule of its own.
        enforced,
        planName: current?.plan?.name ?? null,
        purchasedAt: null,
        expiresAt: null,
        daysRemaining: null,
        includedInPlan: true,
      },
    };
  }

  /**
   * CLOSED. POS used to be bought here as a separate one-time Stripe Checkout; it is now part of the platform plan
   * (Grow and up), so this always answers 400 `POS_INCLUDED_IN_PLAN`. The route and old purchases stay for history.
   */
  async createCheckoutSession(storeId: string, sellerId: string, dto: CreateCheckoutSessionDto) {
    await verifyStoreOwnershipOrForbidden(this.r.storeModel, storeId, sellerId);

    // Closed: POS is part of the platform plan now (Grow and up). Existing purchases and the admin POS-plan records stay as history.
    throw new BadRequestException({ statusCode: 400, code: 'POS_INCLUDED_IN_PLAN', message: 'POS is included in the Grow plan and above. Change your store plan to use it — there is nothing separate to buy.' });
  }

  /**
   * PUBLIC (no auth) status of a POS plan Checkout Session, for the portal's success page when its session cookie has not been
   * restored yet. The Stripe session id is itself the secret; the answer is limited to what the page needs. Anything that is not a
   * POS-plan session (or cannot be retrieved) is a plain 'unknown' — no amounts, emails or customer data, no extra oracle.
   */
  async getCheckoutSessionStatus(sessionId: string) {
    const unknown = { success: true, data: { status: 'unknown' as const, planActivated: false, storeId: null as string | null } };
    if (typeof sessionId !== 'string' || !/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(sessionId)) return unknown;
    const stripe = this.paymentGatewayService.stripeClient;
    if (!stripe) return unknown;
    let session: any;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId);
    } catch {
      return unknown;
    }
    if (!session || session.mode !== 'payment' || session.metadata?.type !== 'pos_purchase') return unknown;
    const status = session.status === 'expired' ? 'expired'
      : session.status === 'complete' && (session.payment_status === 'paid' || session.payment_status === 'no_payment_required') ? 'paid'
      : 'open';
    const planActivated = !!(await this.r.posPurchaseModel.exists({ stripeCheckoutSessionId: sessionId }));
    return { success: true, data: { status, planActivated, storeId: session.metadata?.storeId ? String(session.metadata.storeId) : null } };
  }
}
