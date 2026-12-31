/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { WhatsAppSetupService } from './whatsapp-setup.service';
import { randomBytes } from 'crypto';
import { isValidObjectId } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { StripeConnectService } from '../stripe-connect/stripe-connect.service';
import { TaxService } from '../tax/tax.service';
import { ShippingRatesService, ShippingSettingsInput } from '../shipping-rates/shipping-rates.service';
import { verifyStoreOwnershipStrict } from '../common/store-ownership.util';
import { encryptCredential, decryptCredential, maskSecret } from '../common/credential-encryption.util';
import { PaymentProviderRegistry } from './payment-provider.registry';
import { WhatsAppCloudProvider } from './providers/whatsapp-cloud.provider';
import { toDecryptedPaymentConfig } from './integration-credentials.helper';
import { gatewayKeysForCountry, paymentAvailability, resolveStoreCountry } from './payment-availability.util';
import { catalogEntry, gatewayChargeCurrency, inferGatewayMode } from './payment-provider-catalog';
import { CourierService, CourierSettingsInput } from './couriers/courier.service';
import { COURIER_CATALOG, courierCatalogEntry, enabledCourierProviders, isCourierEnabled } from './couriers/courier-catalog';
import { CourierProviderRegistry } from './couriers/courier-provider.registry';
import { WHATSAPP_EVENTS, WHATSAPP_PARAM_TOKENS, isWhatsAppEvent, resolveWhatsAppEventSettings } from './whatsapp-events';
import {
  STORE_INTEGRATION_PROVIDERS,
  StoreIntegrationDocument,
  StoreIntegrationProvider,
  StoreIntegrationType,
} from './schemas/store-integration.schema';


// Providers with no PaymentProviderRegistry entry at all — not a real-time
// gateway (no API calls, no webhook), so `registry.isSupported()` below
// would always exclude it. Stays available whenever it's in the
// currency-gated list, same as 'stripe' is unconditionally appended.
const REGISTRY_EXEMPT_PROVIDERS: StoreIntegrationProvider[] = ['bank_transfer'];

/** Seller-chosen test/live mode; falls back to `fallback` when absent/invalid. */
function resolveMode(requested: unknown, fallback: 'sandbox' | 'live'): 'sandbox' | 'live' {
  return requested === 'live' || requested === 'sandbox' ? requested : fallback;
}

function maskCredentials(credentials: Record<string, any>): Record<string, string> {
  const masked: Record<string, string> = {};
  for (const [key, value] of Object.entries(credentials)) {
    if (typeof value === 'string') masked[key] = maskSecret(value);
  }
  return masked;
}

@Injectable()
export class StoreIntegrationsService implements OnModuleInit {
  private readonly logger = new Logger(StoreIntegrationsService.name);

  /** Idempotent boot backfill: stores priced in PKR that never had a country are Pakistan stores (that is what the
   *  old schema default silently assumed). Keeps their time zone / verification rules / gateways exactly as before.
   *  Other currencies stay unset on purpose — guessing a country would be wrong; the seller picks it in Settings. */
  async onModuleInit() {
    try {
      const res = await this.repos.storeModel.updateMany({ country: null, baseCurrency: 'PKR' }, { $set: { country: 'PK' } });
      if (res.modifiedCount) this.logger.log(`Backfilled country=PK on ${res.modifiedCount} PKR store(s)`);
    } catch (err: any) {
      this.logger.warn(`Store country backfill skipped: ${err?.message ?? err}`);
    }
  }

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly activityLogService: ActivityLogService,
    private readonly registry: PaymentProviderRegistry,
    private readonly whatsAppProvider: WhatsAppCloudProvider,
    private readonly stripeConnectService: StripeConnectService,
    private readonly taxService: TaxService,
    private readonly shippingRatesService: ShippingRatesService,
    private readonly courierService: CourierService,
    private readonly courierRegistry: CourierProviderRegistry,
    @Optional() private readonly whatsAppSetup?: WhatsAppSetupService,
  ) {}

  private get repos() {
    return this.databaseService.repositories;
  }

  private async assertOwnedStore(storeId: string, sellerId: string) {
    return verifyStoreOwnershipStrict(this.repos.storeModel, storeId, sellerId);
  }

  async assertStoreAccess(storeId: string, sellerId: string) {
    await this.assertOwnedStore(storeId, sellerId);
  }

  // ── Seller-defined custom manual payment methods (Shopify "Custom payment method") ──
  private manualView(m: any) {
    return { id: String(m._id), name: m.name, instructions: m.instructions ?? '', isActive: !!m.isActive, sortOrder: m.sortOrder ?? 0 };
  }

  /** Active + inactive methods for the seller's integrations page (callers already verified the store). */
  async listManualMethods(storeId: string) {
    const rows = await this.repos.manualPaymentMethodModel.find({ storeId, isDelete: false }).sort({ sortOrder: 1, createdAt: 1 }).lean();
    return (rows as any[]).map((m) => this.manualView(m));
  }

  private parseManualBody(body: Record<string, any>, partial: boolean) {
    const out: Record<string, any> = {};
    if (!partial || body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 60) throw new BadRequestException('Name is required (max 60 characters)');
      out.name = name;
    }
    if (body.instructions !== undefined) {
      if (typeof body.instructions !== 'string' || body.instructions.length > 2000) throw new BadRequestException('Instructions must be text up to 2000 characters');
      out.instructions = body.instructions;
    }
    if (body.isActive !== undefined) out.isActive = body.isActive === true;
    if (body.sortOrder !== undefined) {
      const n = Number(body.sortOrder);
      if (!Number.isFinite(n)) throw new BadRequestException('sortOrder must be a number');
      out.sortOrder = Math.trunc(n);
    }
    return out;
  }

  async createManualMethod(storeId: string, sellerId: string, body: Record<string, any>) {
    await this.assertOwnedStore(storeId, sellerId);
    const data = this.parseManualBody(body ?? {}, false);
    const count = await this.repos.manualPaymentMethodModel.countDocuments({ storeId, isDelete: false });
    if (count >= 20) throw new BadRequestException('You can add up to 20 custom payment methods');
    try {
      const doc = await this.repos.manualPaymentMethodModel.create({ storeId, isActive: true, sortOrder: count, ...data });
      return { success: true, data: this.manualView(doc.toObject()) };
    } catch (e: any) {
      if (e?.code === 11000) throw new BadRequestException('A payment method with this name already exists');
      throw e;
    }
  }

  async updateManualMethod(storeId: string, sellerId: string, methodId: string, body: Record<string, any>) {
    await this.assertOwnedStore(storeId, sellerId);
    if (!isValidObjectId(methodId)) throw new NotFoundException('Payment method not found');
    const data = this.parseManualBody(body ?? {}, true);
    try {
      const doc: any = await this.repos.manualPaymentMethodModel
        .findOneAndUpdate({ _id: methodId, storeId, isDelete: false }, { $set: data }, { new: true })
        .lean();
      if (!doc) throw new NotFoundException('Payment method not found');
      return { success: true, data: this.manualView(doc) };
    } catch (e: any) {
      if (e?.code === 11000) throw new BadRequestException('A payment method with this name already exists');
      throw e;
    }
  }

  async deleteManualMethod(storeId: string, sellerId: string, methodId: string) {
    await this.assertOwnedStore(storeId, sellerId);
    if (!isValidObjectId(methodId)) throw new NotFoundException('Payment method not found');
    const res = await this.repos.manualPaymentMethodModel.updateOne({ _id: methodId, storeId, isDelete: false }, { $set: { isDelete: true, isActive: false } });
    if (!res.matchedCount) throw new NotFoundException('Payment method not found');
    return { success: true };
  }

  // ── WhatsApp: per-event switches + template manager ──
  private async loadWhatsApp(storeId: string, sellerId: string) {
    await this.assertOwnedStore(storeId, sellerId);
    const integration = await this.repos.storeIntegrationModel.findOne({ storeId, type: 'whatsapp', provider: 'whatsapp_cloud' });
    if (!integration || integration.status === 'not_connected' || !integration.credentialsEncrypted) {
      throw new BadRequestException('Connect WhatsApp first');
    }
    const accessToken: string = JSON.parse(decryptCredential(integration.credentialsEncrypted, 'INTEGRATIONS')).accessToken;
    return { integration, accessToken, wabaId: integration.config?.wabaId as string | undefined };
  }

  async getWhatsAppNotifications(storeId: string, sellerId: string) {
    await this.assertOwnedStore(storeId, sellerId);
    const integration = await this.repos.storeIntegrationModel.findOne({ storeId, type: 'whatsapp', provider: 'whatsapp_cloud' });
    const events = WHATSAPP_EVENTS.map((event) => ({ event, ...resolveWhatsAppEventSettings(integration?.config, event) }));
    return { success: true, data: { events, paramTokens: WHATSAPP_PARAM_TOKENS } };
  }

  async updateWhatsAppNotification(storeId: string, sellerId: string, body: Record<string, any>) {
    const { integration } = await this.loadWhatsApp(storeId, sellerId);
    if (!isWhatsAppEvent(body?.event)) throw new BadRequestException('Unknown WhatsApp event');
    const event = body.event;
    const $set: Record<string, any> = {};
    if (typeof body.enabled === 'boolean') $set[`config.notifications.${event}.enabled`] = body.enabled;
    if (body.templateName !== undefined) {
      if (typeof body.templateName !== 'string' || !/^[a-z0-9_]{1,512}$/.test(body.templateName)) throw new BadRequestException('Template name must be lowercase letters, numbers and underscores');
      $set[`config.notifications.${event}.templateName`] = body.templateName;
    }
    if (body.languageCode !== undefined) {
      if (typeof body.languageCode !== 'string' || !/^[a-z]{2}(_[A-Z]{2})?$/.test(body.languageCode)) throw new BadRequestException('Invalid language code (e.g. en_US)');
      $set[`config.notifications.${event}.languageCode`] = body.languageCode;
    }
    if (body.params !== undefined) {
      if (!Array.isArray(body.params) || body.params.length > 10 || body.params.some((p: unknown) => !(WHATSAPP_PARAM_TOKENS as readonly string[]).includes(p as string))) {
        throw new BadRequestException('Invalid template variable mapping');
      }
      $set[`config.notifications.${event}.params`] = body.params;
    }
    if (!Object.keys($set).length) throw new BadRequestException('Nothing to update');
    // The template must be unusable only if the seller picks one that does not exist — Meta rejects it at send time; we do not block.
    await this.repos.storeIntegrationModel.updateOne({ _id: integration._id }, { $set });
    return this.getWhatsAppNotifications(storeId, sellerId);
  }

  async listWhatsAppTemplates(storeId: string, sellerId: string) {
    const { accessToken, wabaId } = await this.loadWhatsApp(storeId, sellerId);
    if (!wabaId) throw new BadRequestException('No WhatsApp Business Account is linked to this connection');
    const res = await this.whatsAppProvider.listTemplates(accessToken, wabaId);
    if (!res.ok) throw new BadRequestException(`Meta rejected the request: ${res.error}`);
    return { success: true, data: res.templates };
  }

  async createWhatsAppTemplate(storeId: string, sellerId: string, body: Record<string, any>) {
    const { accessToken, wabaId } = await this.loadWhatsApp(storeId, sellerId);
    if (!wabaId) throw new BadRequestException('No WhatsApp Business Account is linked to this connection');
    const name = String(body?.name ?? '');
    const language = String(body?.language ?? 'en_US');
    const category = String(body?.category ?? 'UTILITY').toUpperCase();
    const bodyText = String(body?.bodyText ?? '').trim();
    const examples: string[] = Array.isArray(body?.examples) ? body.examples.map((e: unknown) => String(e)) : [];
    if (!/^[a-z0-9_]{1,512}$/.test(name)) throw new BadRequestException('Template name must be lowercase letters, numbers and underscores');
    if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(language)) throw new BadRequestException('Invalid language code (e.g. en_US)');
    if (!['UTILITY', 'MARKETING', 'AUTHENTICATION'].includes(category)) throw new BadRequestException('Invalid category');
    if (!bodyText || bodyText.length > 1024) throw new BadRequestException('Body text is required (max 1024 characters)');
    const placeholders = new Set((bodyText.match(/\{\{\d+\}\}/g) ?? []));
    if (examples.length < placeholders.size) throw new BadRequestException(`Provide an example value for each of the ${placeholders.size} variable(s)`);
    const res = await this.whatsAppProvider.createTemplate(accessToken, wabaId, {
      name, language, category: category as 'UTILITY' | 'MARKETING' | 'AUTHENTICATION', bodyText, examples: examples.slice(0, placeholders.size),
    });
    if (!res.ok) throw new BadRequestException(`Meta rejected the template: ${res.error}`);
    return { success: true, data: { id: res.id, status: res.status ?? 'PENDING' } };
  }

  async deleteWhatsAppTemplate(storeId: string, sellerId: string, name: string) {
    const { accessToken, wabaId } = await this.loadWhatsApp(storeId, sellerId);
    if (!wabaId) throw new BadRequestException('No WhatsApp Business Account is linked to this connection');
    if (!/^[a-z0-9_]{1,512}$/.test(name)) throw new BadRequestException('Invalid template name');
    const res = await this.whatsAppProvider.deleteTemplate(accessToken, wabaId, name);
    if (!res.ok) throw new BadRequestException(`Meta rejected the request: ${res.error}`);
    return { success: true };
  }

  private toPublicView(integration: StoreIntegrationDocument) {
    return {
      id: String(integration._id),
      type: integration.type,
      provider: integration.provider,
      mode: integration.mode,
      status: integration.status,
      isEnabledForCheckout: integration.isEnabledForCheckout,
      lastVerifiedAt: integration.lastVerifiedAt,
      lastError: integration.lastError,
      config: { ...integration.config, maskedHints: undefined },
      maskedHints: integration.config?.maskedHints ?? {},
      // Not a secret — it's a routing token embedded in a public webhook
      // URL, not credentials. The seller needs this back to actually
      // register `{yourBackendBaseUrl}/webhooks/payments/{provider}/{webhookToken}`
      // with the gateway. Null for types (e.g. whatsapp) that don't use
      // per-store webhook URLs at all.
      webhookToken: integration.webhookToken ?? null,
      createdAt: (integration as any).createdAt,
      updatedAt: (integration as any).updatedAt,
    };
  }

  /**
   * Available + connected integrations for this store, scoped by its own
   * `baseCurrency` (never a client-supplied currency) — a PKR store only
   * ever sees Pakistani gateways, a USD store only ever sees Stripe. Stripe
   * has no `StoreIntegration` row of its own (see StripePaymentProvider's
   * class doc) — its entry here is synthesized live from the existing
   * per-seller Stripe Connect status instead of being stored twice.
   */
  async list(storeId: string, sellerId: string) {
    const store = await this.assertOwnedStore(storeId, sellerId);
    // Checked directly against the store's REAL currency — not collapsed
    // into a PKR/USD binary, which used to silently treat every non-USD
    // store (GBP, EUR, AED, ...) as if it were PKR (a real bug for the
    // Markets/multi-currency expansion — see the currency-architecture
    // plan's "Real gap #1"). Local (PKR-only) gateways stay currency-gated —
    // a non-PKR store has no use for a PKR-settling provider. Stripe Connect
    // is deliberately NOT gated the same way: it's a per-SELLER capability
    // (one Stripe account, same level `Seller.stripeCustomerId` already
    // lives at), not tied to any one store's currency — a PKR-store seller
    // can and should still be able to connect it here too, the same as they
    // always could from the old standalone "Payment Gateway" Settings card
    // this replaced (see the seller-integrations frontend's
    // `StripeConnectSection`). Only providers with a real implementation
    // registered show up — a gateway without a provider class stays hidden from the
    // seller dashboard until their provider classes exist.
    // UPDATE: availability now follows the store COUNTRY (Shopify reads the store address), not the pricing currency:
    // Pakistani gateways only for Pakistan stores. Stripe is always listed so a seller outside its supported
    // countries sees WHY it is unavailable instead of nothing.
    const country = resolveStoreCountry(store);
    const gateways = gatewayKeysForCountry(country) as StoreIntegrationProvider[];
    const availableProviders: StoreIntegrationProvider[] = [
      ...gateways.filter((p) => this.registry.isSupported(p)),
      ...(paymentAvailability('bank_transfer', country).available ? (['bank_transfer'] as StoreIntegrationProvider[]) : []),
      'stripe',
    ];

    const stored = await this.repos.storeIntegrationModel.find({ storeId, type: 'payment' });
    const byProvider = new Map(stored.map((doc) => [doc.provider, doc]));

    const payment = await Promise.all(
      availableProviders.map(async (provider) => {
        if (provider === 'stripe') {
          const { data } = await this.stripeConnectService.getStatus(sellerId, storeId);
          // A store that already has a Connect account keeps it (it was set up before this rule existed).
          const availability = data.connected ? { available: true, reason: null } : paymentAvailability('stripe', country);
          return {
            available: availability.available,
            unavailableReason: availability.reason,
            catalog: this.catalogView('stripe', store),
            id: null,
            type: 'payment' as const,
            provider: 'stripe' as const,
            // The platform Stripe key decides: an sk_test_ key means every card payment is a Stripe TEST payment.
            mode: (this.stripeConnectService.isTestMode() ? 'sandbox' : 'live') as 'sandbox' | 'live',
            status: data.connected && data.chargesEnabled && data.payoutsEnabled ? 'connected' : data.connected ? 'error' : 'not_connected',
            isEnabledForCheckout: data.connected && data.chargesEnabled && data.payoutsEnabled,
            lastVerifiedAt: null,
            lastError: data.connected && !(data.chargesEnabled && data.payoutsEnabled) ? 'Stripe onboarding incomplete' : null,
            // Stripe Connect settles into the seller's own account in
            // whatever real currency their store is priced in — never
            // hardcoded to USD (that was the same binary-collapse bug as
            // the local-provider gating above).
            config: { displayName: 'Card payment (Stripe)', currency: store.baseCurrency ?? 'USD' },
            maskedHints: {},
            manageVia: { statusUrl: '/api/stripe-connect/status', connectUrl: '/api/stripe-connect/onboarding-link' },
          };
        }
        const doc = byProvider.get(provider);
        const catalog = this.catalogView(provider, store);
        if (doc) return { ...this.toPublicView(doc), available: true, unavailableReason: null, catalog };
        return {
          available: true,
          unavailableReason: null,
          catalog,
          id: null,
          type: 'payment' as const,
          provider,
          mode: 'sandbox' as const,
          status: 'not_connected' as const,
          isEnabledForCheckout: false,
          lastVerifiedAt: null,
          lastError: null,
          config: { currency: gatewayChargeCurrency(provider, store.baseCurrency) },
          maskedHints: {},
        };
      }),
    );

    const manualMethods = await this.listManualMethods(storeId);
    const whatsapp = await this.repos.storeIntegrationModel.findOne({ storeId, type: 'whatsapp', provider: 'whatsapp_cloud' });
    const tax = await this.repos.storeIntegrationModel.findOne({ storeId, type: 'tax', provider: 'taxjar' });
    const shipping = await this.repos.storeIntegrationModel.findOne({ storeId, type: 'shipping', provider: 'shippo' });

    const notConnected = (type: StoreIntegrationType, provider: StoreIntegrationProvider) => ({
      id: null, type, provider, mode: 'live' as const, status: 'not_connected' as const,
      isEnabledForCheckout: false, lastVerifiedAt: null, lastError: null, config: {}, maskedHints: {},
      webhookToken: null,
    });

    return {
      success: true,
      data: {
        payment,
        manualMethods,
        whatsapp: whatsapp ? this.toPublicView(whatsapp) : notConnected('whatsapp', 'whatsapp_cloud'),
        // Real live tax (TaxJar) and shipping-rate (Shippo) connections — see
        // TaxService/ShippingRatesService for what "connected" actually
        // unlocks at checkout. Both are additive/opt-in, so `not_connected`
        // is a completely normal, unbroken state (the existing flat
        // Store.taxRate / per-zone shipping price keeps working).
        tax: tax ? this.toPublicView(tax) : notConnected('tax', 'taxjar'),
        shipping: shipping ? this.toPublicView(shipping) : notConnected('shipping', 'shippo'),
        // Pakistani couriers: only those the platform owner enabled (COURIER_ENABLED_PROVIDERS) are listed at all.
        couriers: await this.listCouriers(storeId, notConnected),
      },
    };
  }

  async connect(storeId: string, sellerId: string, type: StoreIntegrationType, provider: StoreIntegrationProvider, body: Record<string, any>) {
    const store = await this.assertOwnedStore(storeId, sellerId);

    if (!STORE_INTEGRATION_PROVIDERS.includes(provider)) {
      throw new BadRequestException(`Unknown provider "${provider}"`);
    }
    if (provider === 'stripe') {
      throw new BadRequestException(
        'Stripe is connected via the existing Stripe Connect onboarding flow — POST /api/stripe-connect/onboarding-link, not this endpoint.',
      );
    }
    if (provider === 'stripe_standard') {
      throw new BadRequestException('Stripe is connected through Stripe\'s own onboarding — use the "Connect with Stripe" button.');
    }

    if (type === 'payment') {
      // 'stripe' is rejected above, so this is a local gateway. Same country rule as list(): refused here too, not
      // only hidden. (A Pakistan store priced in another currency can connect; checkout then asks the buyer to
      // switch the checkout to PKR — GATEWAY_CURRENCY_MISMATCH.)
      const availability = paymentAvailability(provider, resolveStoreCountry(store));
      if (!availability.available || !(REGISTRY_EXEMPT_PROVIDERS.includes(provider) || this.registry.isSupported(provider))) {
        throw new BadRequestException(availability.reason ?? `"${provider}" is not available for this store`);
      }
      if (catalogEntry(provider)?.generic) return this.connectGeneric(storeId, sellerId, provider, body, store);
      return this.connectPayment(storeId, sellerId, provider, body);
    }
    if (type === 'courier') {
      return this.connectCourier(storeId, sellerId, provider, body);
    }
    if (type === 'whatsapp' && provider === 'whatsapp_cloud') {
      return this.connectWhatsApp(storeId, sellerId, body);
    }
    if (type === 'tax' && provider === 'taxjar') {
      return this.taxService.connect(storeId, sellerId, body.apiToken);
    }
    if (type === 'shipping' && provider === 'shippo') {
      return this.shippingRatesService.connect(storeId, sellerId, body.apiToken, body.originAddress);
    }
    throw new BadRequestException(`"${provider}" does not support type "${type}"`);
  }

  /**
   * Stripe Standard rail: creates (once) the seller's own Standard Stripe account for this store and returns Stripe's
   * hosted onboarding URL. The account id lives on the StoreIntegration row (`config.accountId`); the row stays
   * 'error' ("onboarding incomplete") until Stripe reports charges enabled + details submitted.
   */
  async startStripeStandard(storeId: string, sellerId: string, refreshUrl: string, returnUrl: string) {
    const store = await this.assertOwnedStore(storeId, sellerId);
    const country = resolveStoreCountry(store);
    const availability = paymentAvailability('stripe_standard', country);
    if (!availability.available || !country) throw new BadRequestException(availability.reason ?? 'Stripe is not available for this store.');

    let integration: any = await this.repos.storeIntegrationModel.findOne({ storeId, type: 'payment', provider: 'stripe_standard' });
    let accountId: string | undefined = integration?.config?.accountId;
    if (!accountId) {
      const seller: any = await this.repos.sellerModel.findById(sellerId).select('email').lean();
      accountId = await this.stripeConnectService.createStandardAccount(country, seller?.email, storeId);
      integration = await this.repos.storeIntegrationModel.findOneAndUpdate(
        { storeId, type: 'payment', provider: 'stripe_standard' },
        {
          $set: { sellerId, mode: this.stripeConnectService.isTestMode() ? 'sandbox' : 'live', status: 'error', lastError: 'Stripe onboarding incomplete', 'config.accountId': accountId, 'config.displayName': 'Card payment (Stripe)', 'config.currency': gatewayChargeCurrency('stripe_standard', store.baseCurrency) },
          $setOnInsert: { webhookToken: randomBytes(32).toString('hex'), isEnabledForCheckout: false },
        },
        { new: true, upsert: true },
      );
      await this.logChange(storeId, sellerId, 'integration.connect', integration, { provider: 'stripe_standard' });
    }
    const url = await this.stripeConnectService.createAccountOnboardingUrl(accountId, refreshUrl, returnUrl);
    return { success: true, data: { url } };
  }

  /** Re-reads the Standard account from Stripe (after the seller returns from onboarding) and updates the row. */
  async syncStripeStandard(storeId: string, sellerId: string) {
    const store = await this.assertOwnedStore(storeId, sellerId);
    const integration: any = await this.repos.storeIntegrationModel.findOne({ storeId, type: 'payment', provider: 'stripe_standard' });
    if (!integration?.config?.accountId) throw new BadRequestException('Start the Stripe connection first.');
    const state = await this.stripeConnectService.retrieveAccountState(integration.config.accountId);
    const ready = state.chargesEnabled && state.detailsSubmitted;
    const doc = await this.repos.storeIntegrationModel.findOneAndUpdate(
      { _id: integration._id },
      ready
        ? { $set: { status: 'connected', lastError: null } }
        : { $set: { status: 'error', lastError: 'Stripe onboarding incomplete', isEnabledForCheckout: false } },
      { new: true },
    );
    return { success: true, data: { ...this.toPublicView(doc!), catalog: this.catalogView('stripe_standard', store) } };
  }

  // ── Couriers (type 'courier') ────────────────────────────────────────────────────────────────────────────────

  private async listCouriers(storeId: string, notConnected: (t: StoreIntegrationType, p: StoreIntegrationProvider) => any) {
    const enabled = enabledCourierProviders();
    if (enabled.length === 0) return [];
    const stored = await this.repos.storeIntegrationModel.find({ storeId, type: 'courier', provider: { $in: enabled } });
    const byProvider = new Map(stored.map((d) => [d.provider, d]));
    return enabled.map((key) => {
      const entry = COURIER_CATALOG[key];
      const impl = this.courierRegistry.isSupported(key) ? this.courierRegistry.resolve(key) : null;
      const doc = byProvider.get(key as StoreIntegrationProvider);
      return {
        ...(doc ? this.toPublicView(doc) : notConnected('courier', key as StoreIntegrationProvider)),
        available: true,
        catalog: {
          label: entry.label,
          fields: entry.fields.map((f) => ({ key: f.key, label: f.label, secret: f.secret, optional: !!f.optional })),
          capabilities: impl?.capabilities ?? null,
          verified: (impl as any)?.verified ?? false,
          docsUrl: entry.docsUrl ?? null,
        },
      };
    });
  }

  private async connectCourier(storeId: string, sellerId: string, provider: StoreIntegrationProvider, body: Record<string, any>) {
    const entry = courierCatalogEntry(provider);
    if (!entry || !this.courierRegistry.isSupported(provider)) throw new BadRequestException(`"${provider}" is not a supported courier`);
    if (!isCourierEnabled(provider)) throw new BadRequestException(`${entry.label} is not enabled on this platform yet`);
    const credentials: Record<string, string> = {};
    const missing: string[] = [];
    for (const f of entry.fields) {
      const v = typeof body[f.key] === 'string' ? body[f.key].trim() : '';
      if (!v && !f.optional) missing.push(f.label);
      if (v) credentials[f.key] = v.slice(0, 500);
    }
    if (missing.length) throw new BadRequestException(`${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} required`);
    const mode = resolveMode(body.mode, 'sandbox');
    const credentialsEncrypted = encryptCredential(JSON.stringify(credentials), 'INTEGRATIONS');
    const secretOnly = Object.fromEntries(entry.fields.filter((f) => f.secret && credentials[f.key]).map((f) => [f.key, credentials[f.key]]));
    const doc = await this.repos.storeIntegrationModel.findOneAndUpdate(
      { storeId, type: 'courier', provider },
      {
        $set: { sellerId, mode, status: 'connected', credentialsEncrypted, 'config.displayName': entry.label, 'config.maskedHints': maskCredentials(secretOnly), lastError: null, lastVerifiedAt: null },
        // Same opaque routing token every integration row carries (also the future courier push-webhook route key).
        $setOnInsert: { webhookToken: randomBytes(32).toString('hex'), isEnabledForCheckout: false },
      },
      { new: true, upsert: true },
    );
    await this.logChange(storeId, sellerId, 'integration.connect', doc, { provider, mode });
    return { success: true, data: this.toPublicView(doc) };
  }

  async getCourierSettings(storeId: string, sellerId: string) {
    await this.assertOwnedStore(storeId, sellerId);
    return { success: true, data: await this.courierService.getSettings(storeId) };
  }

  async saveCourierSettings(storeId: string, sellerId: string, input: CourierSettingsInput) {
    await this.assertOwnedStore(storeId, sellerId);
    const data = await this.courierService.saveSettings(storeId, input);
    await this.activityLogService.log({
      storeId, category: 'integrations', action: 'courier.settings_update', description: 'Courier settings updated',
      actorId: sellerId, actorRole: 'seller', targetId: storeId, targetType: 'Store', metadata: { defaultProvider: data.defaultProvider },
    });
    return { success: true, data };
  }

  async updateShippingSettings(storeId: string, sellerId: string, dto: ShippingSettingsInput) {
    await this.assertOwnedStore(storeId, sellerId);
    return this.shippingRatesService.updateSettings(storeId, sellerId, dto);
  }

  /** What the seller UI needs to render a provider card/form and what a buyer can be charged in (from the catalog). */
  private catalogView(provider: string, store: { baseCurrency?: string | null }) {
    const entry = catalogEntry(provider);
    if (!entry) return null;
    return {
      label: entry.label,
      generic: entry.generic,
      fields: entry.generic ? entry.fields : [],
      webhook: entry.webhook,
      webhookSecretLabel: entry.webhookSecretLabel ?? null,
      webhookHelp: entry.webhookHelp ?? null,
      refunds: entry.refunds,
      amountVerified: entry.amountVerified !== false,
      warning: entry.warning ?? null,
      currencies: entry.currencies,
      chargeCurrency: gatewayChargeCurrency(provider, store.baseCurrency),
      docsUrl: entry.docsUrl ?? null,
    };
  }

  /** Connect form for the catalog-driven global gateways (Stripe own keys, PayPal, Razorpay, Paystack, Flutterwave, Mollie). */
  private async connectGeneric(storeId: string, sellerId: string, provider: StoreIntegrationProvider, body: Record<string, any>, store: { baseCurrency?: string | null }) {
    const entry = catalogEntry(provider)!;
    if (entry.unverified) throw new BadRequestException(`${entry.label} is not available yet: it has not been verified with the provider.`);
    const credentials: Record<string, string> = {};
    const missing: string[] = [];
    for (const f of entry.fields) {
      const v = typeof body[f.key] === 'string' ? body[f.key].trim() : '';
      if (!v && !f.optional) missing.push(f.label);
      if (v) credentials[f.key] = v.slice(0, 500);
    }
    if (missing.length) throw new BadRequestException(`${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} required`);
    const credentialsEncrypted = encryptCredential(JSON.stringify(credentials), 'INTEGRATIONS');
    const mode = resolveMode(body.mode, inferGatewayMode(provider, credentials) ?? 'sandbox');
    const displayName = typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim().slice(0, 60) : entry.label;
    const doc = await this.repos.storeIntegrationModel.findOneAndUpdate(
      { storeId, type: 'payment', provider },
      {
        $set: {
          sellerId, mode, status: 'connected', credentialsEncrypted,
          'config.displayName': displayName,
          'config.currency': gatewayChargeCurrency(provider, store.baseCurrency),
          'config.maskedHints': maskCredentials(credentials),
          lastError: null,
          lastVerifiedAt: null,
        },
        $setOnInsert: { webhookToken: randomBytes(32).toString('hex'), isEnabledForCheckout: false },
      },
      { new: true, upsert: true },
    );
    await this.logChange(storeId, sellerId, 'integration.connect', doc, { provider, mode });
    const checked = await this.autoVerify(doc);
    return { success: true, data: { ...this.toPublicView(checked.doc), catalog: this.catalogView(provider, store), verification: checked.result } };
  }

  /**
   * Right after the keys are saved, ask the gateway once with them (the same call the "Test" button makes) so the seller learns
   * at once whether they are right, and a live-mode gateway can be enabled without a second manual step. A failed check only
   * records the reason (`lastError`): it never switches anything on, and it does not change the status, because a few gateways'
   * check endpoints are not confirmed against their documentation and must not lock out valid keys. Never throws.
   */
  private async autoVerify(doc: StoreIntegrationDocument): Promise<{ doc: StoreIntegrationDocument; result: { ok: boolean; message: string } }> {
    let result: { ok: boolean; message: string };
    let timer: NodeJS.Timeout | undefined;
    try {
      if (!this.registry.isSupported(doc.provider)) return { doc, result: { ok: false, message: 'This gateway cannot be checked automatically' } };
      const timeout = new Promise<{ ok: boolean; message: string }>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, message: 'The gateway did not answer in time. Press Test to try again.' }), 15_000);
      });
      const res = await Promise.race([this.registry.resolve(doc.provider).testConnection(toDecryptedPaymentConfig(doc)), timeout]);
      result = { ok: !!res.ok, message: String(res.message ?? '') };
    } catch (err: any) {
      result = { ok: false, message: `The keys could not be checked: ${err?.message ?? 'unknown error'}` };
    } finally {
      if (timer) clearTimeout(timer);
    }
    let updated: StoreIntegrationDocument | null = null;
    try {
      updated = await this.repos.storeIntegrationModel.findOneAndUpdate(
        { _id: doc._id },
        result.ok ? { $set: { lastVerifiedAt: new Date(), lastError: null } } : { $set: { lastError: `Connection check failed: ${result.message}`.slice(0, 300) } },
        { new: true },
      );
    } catch { /* the keys are saved either way; the seller can press Test */ }
    return { doc: updated ?? doc, result };
  }

  private async connectPayment(storeId: string, sellerId: string, provider: StoreIntegrationProvider, body: Record<string, any>) {
    if (provider === 'safepay') {
      const { secretKey, clientId, webhookSecret, displayName } = body;
      if (!secretKey || !clientId) {
        throw new BadRequestException('secretKey and clientId are required');
      }
      // `webhookSecret` is deliberately optional here — Safepay only issues
      // it once a webhook URL is registered in their dashboard, and that URL
      // is only knowable after this call generates `webhookToken` below.
      // Real sequence: connect with just secretKey+clientId -> we hand back
      // the webhookToken-bearing URL -> seller registers it with Safepay,
      // gets a webhookSecret -> PATCH .../:id with { webhookSecret } to add
      // it (see `update()`). Inbound webhooks fail safely (rejected, not a
      // security hole) until it's added — `SafepayPaymentProvider.handleWebhook`
      // simply can't compute a valid HMAC against a null secret.
      const credentials = { secretKey, clientId, webhookSecret: webhookSecret ?? null };
      const credentialsEncrypted = encryptCredential(JSON.stringify(credentials), 'INTEGRATIONS');
      // Test mode toggle: an explicit `mode` wins; otherwise inferred from the key (Safepay live keys contain "_live_").
      const mode = resolveMode(body.mode, String(secretKey).includes('_live_') ? 'live' : 'sandbox');

      const doc = await this.repos.storeIntegrationModel.findOneAndUpdate(
        { storeId, type: 'payment', provider },
        {
          $set: {
            sellerId,
            mode,
            status: 'connected',
            credentialsEncrypted,
            'config.displayName': displayName ?? 'Safepay',
            'config.currency': 'PKR',
            'config.maskedHints': maskCredentials(credentials),
            lastError: null,
            // New credentials / mode have never been tested.
            lastVerifiedAt: null,
          },
          $setOnInsert: { webhookToken: randomBytes(32).toString('hex'), isEnabledForCheckout: false },
        },
        { new: true, upsert: true },
      );

      await this.logChange(storeId, sellerId, 'integration.connect', doc, { provider, mode });
      const checked = await this.autoVerify(doc);
      return { success: true, data: { ...this.toPublicView(checked.doc), verification: checked.result } };
    }

    if (provider === 'jazzcash' || provider === 'payfast' || provider === 'easypaisa') {
      const REQUIRED: Record<string, string[]> = {
        jazzcash: ['merchantId', 'password', 'integritySalt'],
        payfast: ['merchantId', 'securedKey'],
        // Easypaisa REST API: Easypay store id + merchant account number + API username/password.
        easypaisa: ['easypaisaStoreId', 'accountNum', 'username', 'password'],
      };
      const required = REQUIRED[provider];
      const missing = required.filter((k) => !String(body[k] ?? '').trim());
      if (missing.length) throw new BadRequestException(`${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} required`);
      const credentials: Record<string, string> = {};
      for (const k of required) credentials[k] = String(body[k]).trim();
      const credentialsEncrypted = encryptCredential(JSON.stringify(credentials), 'INTEGRATIONS');
      const mode = resolveMode(body.mode, 'sandbox');
      const label = provider === 'jazzcash' ? 'JazzCash' : provider === 'payfast' ? 'PayFast' : 'Easypaisa';

      const doc = await this.repos.storeIntegrationModel.findOneAndUpdate(
        { storeId, type: 'payment', provider },
        {
          $set: {
            sellerId,
            mode,
            status: 'connected',
            credentialsEncrypted,
            'config.displayName': body.displayName ?? label,
            'config.currency': 'PKR',
            // PayFast shows the merchant name on its hosted page; JazzCash bank/product ids are optional overrides.
            ...(body.merchantName ? { 'config.merchantName': String(body.merchantName).slice(0, 60) } : {}),
            ...(provider === 'jazzcash' && body.bankId ? { 'config.bankId': String(body.bankId).slice(0, 20) } : {}),
            ...(provider === 'jazzcash' && body.productId ? { 'config.productId': String(body.productId).slice(0, 20) } : {}),
            'config.maskedHints': maskCredentials(credentials),
            lastError: null,
            lastVerifiedAt: null,
          },
          $setOnInsert: { webhookToken: randomBytes(32).toString('hex'), isEnabledForCheckout: false },
        },
        { new: true, upsert: true },
      );
      await this.logChange(storeId, sellerId, 'integration.connect', doc, { provider, mode });
      const checked = await this.autoVerify(doc);
      return { success: true, data: { ...this.toPublicView(checked.doc), verification: checked.result } };
    }

    if (provider === 'bank_transfer') {
      const { bankName, accountTitle, accountNumber, iban, jazzcashNumber, easypaisaNumber, instructions } = body;
      if (!bankName || !accountTitle || !accountNumber) {
        throw new BadRequestException('bankName, accountTitle and accountNumber are required');
      }
      // No credentialsEncrypted — these fields aren't a secret, they're what
      // gets shown to the buyer at checkout so they know where to send money.
      const doc = await this.repos.storeIntegrationModel.findOneAndUpdate(
        { storeId, type: 'payment', provider },
        {
          $set: {
            sellerId,
            mode: 'live',
            status: 'connected',
            credentialsEncrypted: null,
            config: {
              bankName, accountTitle, accountNumber,
              iban: iban ?? null,
              jazzcashNumber: jazzcashNumber ?? null,
              easypaisaNumber: easypaisaNumber ?? null,
              instructions: instructions ?? null,
              currency: 'PKR',
            },
            lastError: null,
          },
          $setOnInsert: { isEnabledForCheckout: false },
        },
        { new: true, upsert: true },
      );

      await this.logChange(storeId, sellerId, 'integration.connect', doc, { provider, mode: 'live' });
      return { success: true, data: this.toPublicView(doc) };
    }

    // Any other provider has no implementation yet.
    throw new BadRequestException(`"${provider}" is not available yet`);
  }

  private async connectWhatsApp(storeId: string, sellerId: string, body: Record<string, any>) {
    const { code, phoneNumberId, wabaId, businessId, displayName } = body;
    if (!code || !phoneNumberId || !wabaId || !/^\d{5,30}$/.test(String(phoneNumberId)) || !/^\d{5,30}$/.test(String(wabaId))) {
      throw new BadRequestException('code, phoneNumberId and wabaId are required (from the Embedded Signup callback)');
    }

    const { accessToken, expiresAt } = await this.whatsAppProvider.exchangeAuthCode(code);

    // Never trust a client-claimed phoneNumberId/wabaId — prove the token
    // this store's seller actually authenticated with has real access to
    // that phone number on that account, since inbound webhook routing matches
    // purely on the number (see Phase 8 security review).
    const { verified, displayPhone, verifiedName } = await this.whatsAppProvider.verifyPhoneNumberAccess(accessToken, String(wabaId), String(phoneNumberId));
    if (!verified) {
      throw new BadRequestException('This access token does not have access to the given phoneNumberId');
    }

    const existingElsewhere = await this.repos.storeIntegrationModel.findOne({
      type: 'whatsapp',
      'config.phoneNumberId': phoneNumberId,
      storeId: { $ne: storeId },
    });
    if (existingElsewhere) {
      throw new BadRequestException('This WhatsApp phone number is already connected to a different store');
    }

    const credentialsEncrypted = encryptCredential(JSON.stringify({ accessToken }), 'INTEGRATIONS');

    const doc = await this.repos.storeIntegrationModel.findOneAndUpdate(
      { storeId, type: 'whatsapp', provider: 'whatsapp_cloud' },
      {
        $set: {
          sellerId,
          mode: 'live',
          status: 'connected',
          credentialsEncrypted,
          'config.displayName': displayName ?? verifiedName ?? 'WhatsApp Business',
          'config.displayPhone': displayPhone,
          'config.wabaId': wabaId,
          'config.phoneNumberId': phoneNumberId,
          'config.businessId': businessId ?? null,
          'config.tokenExpiresAt': expiresAt,
          lastVerifiedAt: new Date(),
          lastError: null,
        },
        $setOnInsert: { isEnabledForCheckout: false },
      },
      { new: true, upsert: true },
    );

    await this.logChange(storeId, sellerId, 'integration.connect', doc, { provider: 'whatsapp_cloud' });
    // Register the number, subscribe to delivery reports and submit the message templates. A failure here is shown on the
    // card with a "Finish setup" button; the connection itself is already saved.
    await this.whatsAppSetup?.setup(storeId).catch(() => undefined);
    return { success: true, data: this.toPublicView(doc) };
  }

  /**
   * Confirms the stored credentials really work. WhatsApp: Meta's `debug_token`. Payment gateways: a real
   * round-trip to the gateway in the integration's own mode (each provider's `testConnection` — Safepay creates a
   * throw-away tracker, PayFast requests an access token, JazzCash sends a signed inquiry).
   */
  async test(storeId: string, sellerId: string, id: string) {
    await this.assertOwnedStore(storeId, sellerId);
    const integration = await this.repos.storeIntegrationModel.findOne({ _id: id, storeId });
    if (!integration) throw new NotFoundException('Integration not found');

    let ok = false;
    let message = '';
    if (integration.type === 'whatsapp') {
      const config = toDecryptedPaymentConfig(integration);
      const { isValid } = await this.whatsAppProvider.checkTokenValidity(config.credentials.accessToken);
      ok = isValid;
      message = isValid ? 'WhatsApp access token is valid' : 'WhatsApp access token is invalid or expired';
    } else if (integration.type === 'courier') {
      // REAL authenticated call to the courier with the seller's own credentials in the integration's current mode.
      try {
        const conn = await this.courierService.resolveConnection(storeId, integration.provider);
        const result = await conn.provider.testConnection(conn.ctx);
        ok = result.ok;
        message = result.message;
      } catch (err: any) {
        ok = false;
        message = err?.message ?? 'Courier test failed';
      }
    } else if (integration.type === 'payment' && this.registry.isSupported(integration.provider)) {
      // A REAL call to the gateway with the seller's own credentials in the integration's current mode.
      try {
        const result = await this.registry.resolve(integration.provider).testConnection(toDecryptedPaymentConfig(integration));
        ok = result.ok;
        message = result.message;
      } catch (err: any) {
        ok = false;
        message = `Stored credentials could not be used: ${err?.message ?? 'decryption failed'}`;
      }
    } else {
      ok = !!integration.credentialsEncrypted;
      message = ok ? 'Credentials are present and decrypt correctly' : 'No credentials stored';
      if (ok) {
        try {
          decryptCredential(integration.credentialsEncrypted!, 'INTEGRATIONS');
        } catch {
          ok = false;
          message = 'Stored credentials failed to decrypt';
        }
      }
    }

    await this.repos.storeIntegrationModel.updateOne(
      { _id: id },
      ok
        ? { $set: { lastVerifiedAt: new Date(), lastError: null } }
        : { $set: { status: 'error', lastError: message } },
    );
    await this.logChange(storeId, sellerId, 'integration.test', integration, { result: ok ? 'ok' : 'failed' });

    return { success: true, data: { ok, message } };
  }

  async update(
    storeId: string,
    sellerId: string,
    id: string,
    patch: { isEnabledForCheckout?: boolean; displayName?: string; webhookSecret?: string; mode?: 'sandbox' | 'live' },
  ) {
    await this.assertOwnedStore(storeId, sellerId);
    const integration = await this.repos.storeIntegrationModel.findOne({ _id: id, storeId });
    if (!integration) throw new NotFoundException('Integration not found');

    const modeChange = (patch.mode === 'live' || patch.mode === 'sandbox') && patch.mode !== integration.mode ? patch.mode : null;
    if (modeChange && integration.type !== 'payment' && integration.type !== 'courier') throw new BadRequestException('Only payment and courier integrations have a test mode');
    const effectiveMode = modeChange ?? integration.mode;
    if (patch.isEnabledForCheckout && effectiveMode === 'live' && integration.provider !== 'bank_transfer' && (modeChange || !integration.lastVerifiedAt)) {
      throw new BadRequestException('Run a successful test before enabling a live-mode integration for checkout');
    }

    const $set: Record<string, any> = {};
    if (typeof patch.isEnabledForCheckout === 'boolean') $set.isEnabledForCheckout = patch.isEnabledForCheckout;
    if (patch.displayName) $set['config.displayName'] = patch.displayName;
    if (modeChange) {
      // Test <-> live switch (Shopify "Test mode"): sandbox and live credentials differ, so the new mode is untested
      // and is taken out of checkout until the seller tests it.
      $set.mode = modeChange;
      $set.lastVerifiedAt = null;
      $set.lastError = null;
      $set.isEnabledForCheckout = false;
    }

    // Step 2 of the connect flow's own doc comment: the seller only gets a
    // real webhookSecret from the gateway's dashboard AFTER registering the
    // webhookToken-bearing URL there, which is only knowable after connect()
    // already ran — so it arrives here, later, merged into the existing
    // encrypted credential blob rather than requiring a second connect() call.
    if (patch.webhookSecret) {
      if (!integration.credentialsEncrypted) {
        throw new BadRequestException('Connect this integration with its API credentials first');
      }
      const existing = JSON.parse(decryptCredential(integration.credentialsEncrypted, 'INTEGRATIONS'));
      const merged = { ...existing, webhookSecret: patch.webhookSecret };
      $set.credentialsEncrypted = encryptCredential(JSON.stringify(merged), 'INTEGRATIONS');
      $set['config.maskedHints'] = maskCredentials(merged);
      $set.lastError = null;
    }

    const doc = await this.repos.storeIntegrationModel.findOneAndUpdate({ _id: id, storeId }, { $set }, { new: true });
    await this.logChange(storeId, sellerId, 'integration.update', doc!, {
      changedFields: Object.keys($set).map((f) => (f === 'credentialsEncrypted' ? 'credentials.webhookSecret' : f)),
    });
    return { success: true, data: this.toPublicView(doc!) };
  }

  /** Wipes the credential blob and reverts to `not_connected` — keeps the row (audit trail, webhookToken history) rather than hard-deleting it. */
  async disconnect(storeId: string, sellerId: string, id: string) {
    await this.assertOwnedStore(storeId, sellerId);
    const integration = await this.repos.storeIntegrationModel.findOne({ _id: id, storeId });
    if (!integration) throw new NotFoundException('Integration not found');

    const doc = await this.repos.storeIntegrationModel.findOneAndUpdate(
      { _id: id, storeId },
      {
        $set: {
          status: 'not_connected',
          credentialsEncrypted: null,
          isEnabledForCheckout: false,
          'config.maskedHints': {},
          lastVerifiedAt: null,
          lastError: null,
        },
      },
      { new: true },
    );
    await this.logChange(storeId, sellerId, 'integration.disconnect', doc!, { provider: integration.provider });
    return { success: true, message: 'Integration disconnected' };
  }

  private async logChange(storeId: string, sellerId: string, action: string, integration: StoreIntegrationDocument, metadata: Record<string, any>) {
    await this.activityLogService.log({
      storeId,
      category: 'integrations',
      action,
      description: `${integration.type}/${integration.provider} — ${action}`,
      actorId: sellerId,
      actorRole: 'seller',
      targetId: String(integration._id),
      targetType: 'StoreIntegration',
      isSecurityAlert: true,
      metadata,
    });
  }
}
