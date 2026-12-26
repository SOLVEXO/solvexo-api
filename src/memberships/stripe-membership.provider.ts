import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { DatabaseService } from '../database/databaseservice';
import { StripeConnectService } from '../stripe-connect/stripe-connect.service';
import { stripeConnectCountries, resolveStoreCountry, countryName, paymentAvailability } from '../integrations/payment-availability.util';
import { toStripeAmount } from '../common/stripe-amount.util';
import { storePublicUrl } from '../newsletter/marketing-email.util';

export interface StripeAvailability { available: boolean; reason: string | null; }

/**
 * Where a store's subscriptions live. 'destination': on the platform account, transferred to the seller's Express
 * account (stores in STRIPE_CONNECT_COUNTRIES). 'direct': on the seller's own Standard account (every other Stripe
 * country); every later call about such a subscription must name that account.
 */
type Rail = { rail: 'destination' | 'direct'; account: string };

const onAccount = (account?: string | null): { stripeAccount?: string } => (account ? { stripeAccount: account } : {});

/**
 * Automatic card renewal for memberships through Stripe, TEST MODE ONLY unless MEMBERSHIPS_STRIPE_ALLOW_LIVE=true.
 *
 * Money rule: a destination charge on the platform account whose whole amount is transferred to the seller's own
 * connected account (`transfer_data.destination`), NO application fee, no commission, nothing kept by Solvexo and
 * nothing parked in the internal ledger. Stores whose country Stripe Connect serves here
 * (`STRIPE_CONNECT_COUNTRIES`, default US) use that. Stores in another country Stripe supports use their own
 * Standard account (the `stripe_standard` integration): the subscription is a DIRECT charge on that account, again
 * with no fee. Everything else (e.g. Pakistan, where Stripe has no accounts) stays on manual billing.
 */
@Injectable()
export class StripeMembershipProvider {
  readonly name = 'stripe' as const;
  private readonly logger = new Logger(StripeMembershipProvider.name);
  private _client: InstanceType<typeof Stripe> | null = null;

  constructor(
    private readonly db: DatabaseService,
    private readonly connect: StripeConnectService,
    private readonly config: ConfigService,
  ) {}

  /** The Stripe SDK client. Refuses a live key unless explicitly allowed. */
  client(): InstanceType<typeof Stripe> {
    if (this._client) return this._client;
    const key = this.config.get<string>('STRIPE_SECRET_KEY');
    if (!key) throw new BadRequestException('Stripe is not configured on this server');
    if (key.startsWith('sk_live') && this.config.get<string>('MEMBERSHIPS_STRIPE_ALLOW_LIVE') !== 'true') {
      throw new BadRequestException('Automatic membership billing is limited to Stripe test mode until live mode is switched on');
    }
    this._client = new Stripe(key, { apiVersion: '2025-02-24.acacia' as any, typescript: true });
    return this._client;
  }

  /** Why a store can or cannot charge members automatically. */
  async availability(storeId: string): Promise<StripeAvailability> {
    const r = await this.resolveRail(storeId);
    return 'account' in r ? { available: true, reason: null } : { available: false, reason: r.reason };
  }

  private async resolveRail(storeId: string): Promise<Rail | { reason: string }> {
    if (this.config.get<string>('MEMBERSHIPS_STRIPE_ENABLED') !== 'true') {
      return { reason: 'Automatic card renewal is not switched on for this platform yet.' };
    }
    if (!this.config.get<string>('STRIPE_SECRET_KEY')) return { reason: 'Stripe is not configured on this server.' };
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('country baseCurrency').lean();
    if (!store) return { reason: 'Store not found.' };
    const country = resolveStoreCountry(store);
    if (country && stripeConnectCountries().includes(country)) {
      const account = await this.connect.getEligibleConnectAccountForStore(storeId);
      if (!account) return { reason: 'Connect your Stripe account (Settings -> Integrations) and finish its setup to charge members automatically.' };
      return { rail: 'destination', account };
    }
    if (country && paymentAvailability('stripe_standard', country).available) {
      const integration: any = await this.db.repositories.storeIntegrationModel
        .findOne({ storeId, type: 'payment', provider: 'stripe_standard', status: 'connected', isDelete: { $ne: true } })
        .select('config')
        .lean();
      const account = integration?.config?.accountId;
      if (!account) return { reason: 'Connect Stripe (Settings -> Integrations) and finish its setup to charge members automatically.' };
      return { rail: 'direct', account: String(account) };
    }
    return { reason: `Auto billing is not available in ${country ? countryName(country) : 'your country'} yet; use Manual billing.` };
  }

  private async assertAvailable(storeId: string): Promise<Rail> {
    const r = await this.resolveRail(storeId);
    if (!('account' in r)) throw new BadRequestException(r.reason);
    return r;
  }

  /** Is this connected account really this store's own Standard account? (Webhook events name the account.) */
  async isStoreAccount(storeId: string, accountId: string): Promise<boolean> {
    const integration: any = await this.db.repositories.storeIntegrationModel
      .findOne({ storeId, provider: 'stripe_standard', 'config.accountId': accountId })
      .select('_id')
      .lean();
    return !!integration;
  }

  /** One Stripe product per plan, created lazily and remembered on the plan. */
  async ensureProduct(plan: any, planModel: any, account: string | null = null): Promise<string> {
    // a product exists on ONE Stripe account: create it again when the plan is now sold on another one
    if (plan.stripeProductId && (plan.stripeProductAccount ?? null) === account) return plan.stripeProductId;
    const product = await this.client().products.create({ name: String(plan.name).slice(0, 250), metadata: { planId: String(plan._id), storeId: String(plan.storeId) } }, { idempotencyKey: `memplan:${plan._id}${account ? `:${account}` : ''}`, ...onAccount(account) });
    await planModel.updateOne({ _id: plan._id }, { $set: { stripeProductId: product.id, stripeProductAccount: account } });
    return product.id;
  }

  private recurring(plan: any) {
    return { interval: plan.interval as 'week' | 'month' | 'year', interval_count: plan.intervalCount ?? 1 };
  }

  /** Hosted Checkout (subscription mode). The seller's connected account receives every payment in full. */
  async createCheckout(args: { storeId: string; plan: any; planModel: any; customerId: string; email: string; successUrl: string; cancelUrl: string }): Promise<{ url: string; id: string }> {
    const { rail, account } = await this.assertAvailable(args.storeId);
    const direct = rail === 'direct' ? account : null;
    const productId = await this.ensureProduct(args.plan, args.planModel, direct);
    const meta = { purpose: 'member_subscription', storeId: args.storeId, customerId: args.customerId, planId: String(args.plan._id) };
    const bucket = Math.floor(Date.now() / 300_000); // the same buyer double-clicking inside 5 minutes gets the same session
    const session = await this.client().checkout.sessions.create(
      {
        mode: 'subscription',
        customer_email: args.email,
        client_reference_id: args.customerId,
        line_items: [{ quantity: 1, price_data: { currency: String(args.plan.currency).toLowerCase(), unit_amount: toStripeAmount(args.plan.amount, args.plan.currency), recurring: this.recurring(args.plan), product: productId } }],
        subscription_data: {
          ...(direct ? {} : { transfer_data: { destination: account } }),
          ...(args.plan.trialDays > 0 ? { trial_period_days: args.plan.trialDays } : {}),
          metadata: meta,
        },
        metadata: meta,
        success_url: args.successUrl,
        cancel_url: args.cancelUrl,
      },
      { idempotencyKey: `memcheckout:${args.storeId}:${args.customerId}:${args.plan._id}:${bucket}`, ...onAccount(direct) },
    );
    if (!session.url) throw new BadRequestException('Stripe did not return a checkout link');
    return { url: session.url, id: session.id };
  }

  async getSubscription(providerSubscriptionId: string, account: string | null = null): Promise<any> {
    return this.client().subscriptions.retrieve(providerSubscriptionId, {}, onAccount(account));
  }

  async setCancelAtPeriodEnd(providerSubscriptionId: string, cancel: boolean, account: string | null = null): Promise<void> {
    await this.client().subscriptions.update(providerSubscriptionId, { cancel_at_period_end: cancel }, onAccount(account));
  }

  /** Pause = stop collecting (invoices are voided); resume = collect again from the next invoice. */
  async setPaused(providerSubscriptionId: string, paused: boolean, account: string | null = null): Promise<void> {
    await this.client().subscriptions.update(providerSubscriptionId, { pause_collection: paused ? { behavior: 'void' } : ('' as any) }, onAccount(account));
  }

  /** Upgrade bills the prorated difference now; a downgrade is applied by us at the next period (no proration). */
  async changePlan(providerSubscriptionId: string, newPlan: any, planModel: any, mode: 'upgrade' | 'downgrade', account: string | null = null): Promise<void> {
    const sub: any = await this.getSubscription(providerSubscriptionId, account);
    const item = sub.items?.data?.[0];
    if (!item) throw new BadRequestException('The Stripe subscription has no item to change');
    const productId = await this.ensureProduct(newPlan, planModel, account);
    await this.client().subscriptions.update(providerSubscriptionId, {
      items: [{ id: item.id, price_data: { currency: String(newPlan.currency).toLowerCase(), unit_amount: toStripeAmount(newPlan.amount, newPlan.currency), recurring: this.recurring(newPlan), product: productId } }],
      proration_behavior: mode === 'upgrade' ? 'always_invoice' : 'none',
      metadata: { planId: String(newPlan._id) },
    }, onAccount(account));
  }

  /** End the subscription now (dunning exhausted). */
  async cancelNow(providerSubscriptionId: string, account: string | null = null): Promise<void> {
    await this.client().subscriptions.cancel(providerSubscriptionId, {}, onAccount(account));
  }

  /** Stripe's hosted page where the member replaces the card. */
  async paymentMethodUpdateUrl(providerCustomerId: string, storeId: string, account: string | null = null): Promise<string> {
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId }).select('slug customDomain customDomainStatus').lean();
    const base = storePublicUrl(store);
    try {
      const portal = await this.client().billingPortal.sessions.create({ customer: providerCustomerId, ...(base ? { return_url: `${base}/memberships` } : {}) }, onAccount(account));
      return portal.url;
    } catch (e: any) {
      // a seller's own account must have the customer portal switched on in its Stripe dashboard
      this.logger.warn(`billing portal failed for store ${storeId}: ${e?.message}`);
      throw new BadRequestException('The card cannot be updated online right now. Please contact the store.');
    }
  }

  /** Constructs the event from the raw body: throws on a bad signature. */
  verifyWebhook(rawBody: Buffer, signature: string | undefined): any {
    // Stripe signs "events on your account" and "events on connected accounts" with different secrets
    const secrets = ['MEMBERSHIPS_STRIPE_WEBHOOK_SECRET', 'MEMBERSHIPS_STRIPE_CONNECT_WEBHOOK_SECRET']
      .map((k) => this.config.get<string>(k))
      .filter((v): v is string => !!v);
    if (!secrets.length) throw new BadRequestException('MEMBERSHIPS_STRIPE_WEBHOOK_SECRET is not set');
    if (!signature) throw new BadRequestException('Missing Stripe signature');
    let failure = '';
    for (const secret of secrets) {
      try {
        return this.client().webhooks.constructEvent(rawBody, signature, secret);
      } catch (e: any) {
        failure = e?.message;
      }
    }
    throw new BadRequestException(`Webhook signature verification failed: ${failure}`);
  }
}
