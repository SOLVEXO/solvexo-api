import { WHATSAPP_ORDER_EVENTS, resolveWhatsAppEventSettings } from '../integrations/whatsapp-events';
import { computeTip } from '../common/tipping.util';
import { taxExemptStoreIds } from '../common/tax-exempt.util';
import { attachRuleVariants, RULE_PRODUCT_FIELDS, type RuleProduct } from '../common/collection-rules.util';
import { cleanBillingAddress } from '../common/billing-address.util';
import { activeClause, visitorOverrides, NO_OVERRIDES } from '@/common/rollout-context';
import { preorderCanFill } from '../common/preorder.util';
import { cleanValues } from './checkout-custom-fields.util';
import { assertBundleInStock, componentDisplayName } from '../common/bundle.util';
import { B2BContextService } from '../b2b/b2b-context.service';
import { CheckoutRulesService, buildContext as buildRuleContext } from '../checkout-rules/checkout-rules.service';
import { applyShippingRules as applyRuleShipping, filterPaymentMethods as filterRulePaymentMethods } from '../checkout-rules/checkout-rules.util';
import { filterPaymentMethodsForB2B } from '../b2b/b2b-order.util';
import { CodProtectionService } from '../cod-protection/cod-protection.service';
import { CustomerSegmentsService } from '../customer-segments/customer-segments.service';
import { assertOrderQuantity } from '@/products/selling-options.util';
import { LicensesService, MAX_KEY_UNITS_PER_ITEM } from '@/licenses/licenses.service';
import { MembersGateService } from '@/memberships/members-gate.service';
import { TicketsService } from '@/tickets/tickets.service';
import { isPayWhatYouWant, resolvePayWhatYouWantPrice } from '@/common/pay-what-you-want.util';
import { loadOfferContext, tiersForProduct } from '@/common/quantity-offers.loader';
import { pickTier, tierUnitPrice } from '@/common/quantity-offers.util';
import { copiesLeft } from '@/common/digital-copies.util';
import { isValidObjectId, Types } from 'mongoose';
import { resolveZoneShippingPrice } from '@/shipping-zones/shipping-rate.util';
import { ratesForGroup, type EstimateRate } from './shipping-estimate.util';
import type { ShippingEstimateDto } from './dto/shipping-estimate.dto';
import { countriesServedElsewhere, isRestOfWorld, localAreaMatch, meetsMinOrderAmount, postcodeMatch, restOfWorldCovers, zoneCoversAddress } from '@/shipping-zones/shipping-zone-match.util';
import { GENERAL_GROUP_KEY, ShippingSelection, addressRequired, groupItemsByProfile, normalizeSelections, radiusMatch, zoneInGroup } from '@/shipping-zones/shipping-profile.util';
import { ShippingProfilesService } from '@/shipping-zones/shipping-profiles.service';
import { resolveRegionRate as resolveTaxRegionRate, shippingTaxFromRate } from '@/tax/shipping-tax.util';
import { geocodeAddress } from '@/common/geocoding/geocoding.util';
import { StoreTaxConfig, TaxItemContext, collectionIdsForProduct, pricesIncludeTaxFor, resolveItemTaxRate, splitLineTax, isTaxCollectionOff } from '@/tax/tax-rules.util';
import { digitalVatRate } from '@/tax/digital-vat.util';
import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { DatabaseService } from '@/database/databaseservice';
import { availableStock, AVAILABLE_STOCK_EXPR, isPurchasableOnline } from '@/common/stock-availability.util';
import { MarketingService } from '@/marketing/marketing.service';
import { AdminConfigService } from '@/admin-config/admin-config.service';
import { ExchangeRateService } from '@/exchange-rate/exchange-rate.service';
import { FxSnapshot } from '@/exchange-rate/schemas/exchange-rate.schema';
import { GiftCardsService } from '@/gift-cards/gift-cards.service';
import { DiscountsService } from '@/discounts/discounts.service';
import { pickBestAutoDiscount } from '@/discounts/auto-discount.util';
import { resolveBuyerStoreScope } from '@/common/store-scope.util';
import { TaxService } from '@/tax/tax.service';
import { ShippingRatesService } from '@/shipping-rates/shipping-rates.service';
import { EntitlementsService, trimToMarketsLimit } from '@/platform-plans/entitlements.service';
import { StripeConnectService } from '@/stripe-connect/stripe-connect.service';
import { StoreCreditService } from '@/store-credit/store-credit.service';
import { shouldShowDutiesNotice } from '@/shipping-rates/customs.util';
import { selectCouponEligibleItems } from './coupon-eligibility.util';
import { TargetCollection, TargetProduct, buyXGetYDiscounts, fixedProductDiscounts, freeShippingApplies, productsInCollections, targetedProductIds, appliedCodes, canCombineCodes, couponClass, sortByClass } from './coupon-targets.util';
import { MarketsService, isProductAvailableInMarket } from '@/markets/markets.service';
import { MarketPricingService, fixedPriceFor, type FixedMarketPrice } from '@/markets/market-pricing.service';
import {
  marketAdjustedNativeAmount,
  marketRuleChangesPrice,
  normalizeCountryCode,
  normalizeLocale,
} from '@/markets/market-price.util';

// Fallback currency for the rare case a store's own `baseCurrency` can't be
// resolved (e.g. store doc missing at read time). Every real `ShippingZone`
// is now store-owned and priced in that store's own `baseCurrency` — see
// `resolveZoneSourceCurrency` below. (The old platform-wide admin zone table,
// always implicitly PKR, was removed — no admin-level checkout fallback.)
const SHIPPING_ZONE_CURRENCY = 'PKR';

/**
 * Shopify rule: a store with no payment provider can't take cards. Online card payment
 * ('stripe', plus 'split' which charges its digital part the same way) is offered only when
 * the store has a provider (an eligible Stripe Connect account); COD / bank transfer are untouched.
 */
export function stripCardMethodsIfNoProvider(methods: string[], cardAvailable: boolean): string[] {
  return cardAvailable ? methods : methods.filter((m) => m !== 'stripe' && m !== 'split');
}

const MAX_GIFT_CARDS = 5;

/** What earlier codes of the same stack already took. */
interface CouponRun {
  productLines: Set<any>;
  orderBasis: Map<any, number> | null;
}

@Injectable()
export class CheckoutService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly marketingService: MarketingService,
    private readonly adminConfigService: AdminConfigService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly giftCardsService: GiftCardsService,
    private readonly discountsService: DiscountsService,
    private readonly taxService: TaxService,
    private readonly shippingRatesService: ShippingRatesService,
    private readonly entitlementsService: EntitlementsService,
    private readonly stripeConnectService: StripeConnectService,
    private readonly storeCreditService: StoreCreditService,
    private readonly profilesService: ShippingProfilesService,
    private readonly marketsService: MarketsService,
    private readonly marketPricingService: MarketPricingService,
    // Last + optional so positional-constructor specs keep working; provided by CheckoutModule.
    @Optional() private readonly customerSegments?: CustomerSegmentsService,
    @Optional() private readonly licenses?: LicensesService,
    // Wholesale (B2B) prices, rules and payment restrictions for approved company buyers; retail buyers are unaffected.
    @Optional() private readonly b2bContext?: B2BContextService,
    // Hides cash on delivery up front when the store's COD rules already refuse this order (placement re-checks it).
    @Optional() private readonly codProtection?: CodProtectionService,
    // The store's own declarative checkout rules (discounts, payment / shipping filters, validation blocks).
    @Optional() private readonly checkoutRules?: CheckoutRulesService,
    // "Members only" products: the buyer must hold a live membership of the product's plan. The server-side gate, whatever the storefront shows.
    @Optional() private readonly membersGate?: MembersGateService,
    @Optional() private readonly tickets?: TicketsService,
  ) {}

  private round(n: number) {
    return Math.round(n * 100) / 100;
  }

  /**
   * The ONE place a checkout's payable total is derived: items subtotal +
   * shipping + tax. `taxAmount` is fixed at `createCheckout` time (stamped
   * per item as `taxUSD`, which `PaymentService.createOrder` later sums into
   * the order total and the seller's `settlementAmount`), so every later
   * recompute — shipping, coupon, gift card, reward voucher, and their
   * removals — MUST include it, otherwise the buyer is charged without tax
   * while the order/ledger count it (the platform would fund the tax).
   * Coupon / reward-voucher changes re-quote item tax first (`requoteItemTax`),
   * so tax follows the discounted price; gift card / store credit never touch it.
   */
  checkoutTotal(subtotal: number, parts: { shippingFee?: number | null; taxAmount?: number | null; tipAmount?: number | null }): number {
    return this.round((subtotal || 0) + (parts.shippingFee || 0) + (parts.taxAmount || 0) + (parts.tipAmount || 0));
  }

  /**
   * Shopify taxes the DISCOUNTED price: rescales each item's item-tax (`taxUSD` minus `shippingTaxUSD`)
   * by (price after coupon) / (price before coupon) and moves `checkout.taxAmount` by the same delta.
   * Gift card / store credit are payment-like, so they are added back into both sides and never change tax.
   * Layer-order independent (uses the per-item discount fields, not the "before" snapshots). Idempotent:
   * always derived from the stamped `itemTaxBeforeDiscountUSD`. Call after any coupon/voucher distribute or
   * revert, BEFORE `checkoutTotal`, and persist `taxAmount` + items. Shipping tax is untouched.
   * Mutates items + checkout.taxAmount in place; returns the new taxAmount.
   */
  requoteItemTax(items: any[], checkout: any): number {
    let delta = 0;
    let includedDelta = 0;
    for (const item of items) {
      const shipTax = item.shippingTaxUSD ?? 0;
      const oldTax = item.taxUSD ?? 0;
      const base = item.itemTaxBeforeDiscountUSD ?? this.round(oldTax - shipTax);
      item.itemTaxBeforeDiscountUSD = base;
      const coupon = item.couponDiscountUSD ?? 0;
      const gross = (item.totalPrice ?? 0) + coupon + (item.giftCardDiscountUSD ?? 0) + (item.storeCreditDiscountUSD ?? 0);
      const net = Math.max(0, gross - coupon);
      const itemTax = gross > 0 ? this.round(base * (net / gross)) : base;
      const newTax = this.round(itemTax + shipTax);
      if (newTax !== oldTax) {
        item.taxUSD = newTax;
        delta += this.exchangeRateService.convertWithSnapshots(
          newTax - oldTax, item.currency ?? checkout.currency, checkout.currency, (checkout.fxSnapshots as any) ?? [],
        );
      }
      // Tax-inclusive lines: the tax inside the price shrinks with the discounted price too (display only —
      // never part of checkoutTotal).
      const shipInc = item.shippingIncludedTaxUSD ?? 0;
      const oldInc = item.includedTaxUSD ?? 0;
      const baseInc = item.includedTaxBeforeDiscountUSD ?? this.round(oldInc - shipInc);
      item.includedTaxBeforeDiscountUSD = baseInc;
      const newInc = this.round((gross > 0 ? this.round(baseInc * (net / gross)) : baseInc) + shipInc);
      if (newInc !== oldInc) {
        item.includedTaxUSD = newInc;
        includedDelta += this.exchangeRateService.convertWithSnapshots(
          newInc - oldInc, item.currency ?? checkout.currency, checkout.currency, (checkout.fxSnapshots as any) ?? [],
        );
      }
    }
    checkout.includedTaxAmount = Math.max(0, this.round((checkout.includedTaxAmount || 0) + includedDelta));
    checkout.taxAmount = Math.max(0, this.round((checkout.taxAmount || 0) + delta));
    return checkout.taxAmount;
  }

  /** Tax context per checkout item (identity-keyed): variant `taxable` flag, product category and the collections
   *  the product belongs to (manual list or automatic rules) — only queried for what the stores' overrides need. */
  private async buildTaxItemContexts(items: any[], cfgByStore: Map<string, StoreTaxConfig>): Promise<Map<any, TaxItemContext>> {
    const { productVariantModel, productModel, collectionModel } = this.databaseService.repositories;
    const out = new Map<any, TaxItemContext>();
    const variantIds = [...new Set(items.map((i) => i.variantId).filter(Boolean))] as string[];
    const variants: any[] = variantIds.length ? await productVariantModel.find({ _id: { $in: variantIds } }).select('taxable').lean() : [];
    const nonTaxable = new Set(variants.filter((v) => v.taxable === false).map((v) => String(v._id)));
    const storesWithOverrides = [...cfgByStore.entries()].filter(([, c]) => (c.taxOverrides ?? []).length > 0).map(([id]) => id);
    const productInfo = new Map<string, { categoryId: string | null; subCategoryId: string | null; name: string; tags: string[] } & RuleProduct>();
    const collectionsByStore = new Map<string, any[]>();
    if (storesWithOverrides.length > 0) {
      const productIds = [...new Set(items.filter((i) => storesWithOverrides.includes(i.storeId)).map((i) => i.productId).filter(Boolean))] as string[];
      const products: any[] = productIds.length ? await productModel.find({ _id: { $in: productIds } }).select(`categoryId subCategoryId name tags ${RULE_PRODUCT_FIELDS}`).lean() : [];
      for (const p of products) productInfo.set(String(p._id), { categoryId: p.categoryId ? String(p.categoryId) : null, subCategoryId: p.subCategoryId ? String(p.subCategoryId) : null, name: p.name ?? '', tags: p.tags ?? [], vendor: p.vendor, merchantType: p.merchantType });
      const cols: any[] = await collectionModel.find({ storeId: { $in: storesWithOverrides }, isDelete: false }).select('storeId productIds type rules').lean();
      await attachRuleVariants(productVariantModel, [...productInfo].map(([id, facts]) => ({ id, facts })), cols);
      for (const c of cols) collectionsByStore.set(c.storeId, [...(collectionsByStore.get(c.storeId) ?? []), c]);
    }
    for (const item of items) {
      const info = productInfo.get(String(item.productId));
      out.set(item, {
        taxable: item.giftCardValue == null && !(item.variantId && nonTaxable.has(String(item.variantId))),
        categoryId: info?.categoryId ?? null,
        subCategoryId: info?.subCategoryId ?? null,
        collectionIds: info ? collectionIdsForProduct({ id: String(item.productId), ...info }, collectionsByStore.get(item.storeId) ?? []) : [],
      });
    }
    return out;
  }

  /** A seller-owned zone is priced in that store's own `baseCurrency`.
   *  `storeBaseCurrency` is the caller's already-fetched store doc's
   *  currency (or null if unknown), passed in rather than re-queried per
   *  zone; falls back to SHIPPING_ZONE_CURRENCY only if that's missing. */
  /** Total shipping weight (kg) of checkout/cart lines; lines are matched to variants by `variantKey`. */
  /** Bundle components for the order line, with a readable name per component (looked up once here, frozen on the order). */
  private async snapshotBundleComponents(components: any[]) {
    if (components.length === 0) return [];
    const { productModel, productVariantModel } = this.databaseService.repositories as any;
    const [products, variants] = await Promise.all([
      productModel.find({ _id: { $in: components.map((c) => c.productId) } }).select('name').lean(),
      productVariantModel.find({ _id: { $in: components.map((c) => c.variantId) } }).select('options').lean(),
    ]);
    const pName = new Map<string, string>(products.map((p: any) => [String(p._id), p.name]));
    const vOpts = new Map<string, any[]>(variants.map((v: any) => [String(v._id), v.options ?? []]));
    return components.map((c: any) => ({ productId: c.productId, variantId: c.variantId, quantity: c.quantity, name: c.name ?? componentDisplayName(pName.get(String(c.productId)), vOpts.get(String(c.variantId))) }));
  }

  private async totalWeightKgForLines(lines: { variantId?: string | null; quantity?: number }[]): Promise<number> {
    const ids = [...new Set(lines.map((l) => l.variantId).filter(Boolean) as string[])];
    if (ids.length === 0) return 0;
    const variants = await this.databaseService.repositories.productVariantModel.find({ _id: { $in: ids } }).select('shippingWeight').lean();
    const byId = new Map(variants.map((v: any) => [String(v._id), v.shippingWeight]));
    return this.shippingRatesService.computeTotalWeightKg(
      lines.map((l) => ({ shippingWeight: l.variantId ? byId.get(l.variantId) ?? null : null, quantity: l.quantity ?? 1 })),
    );
  }

  /** The cart page's "Estimated shipping": rates for an address before checkout starts. Prices and weights are read here, never taken from the browser. */
  async estimateShipping(dto: ShippingEstimateDto) {
    const { productVariantModel, productModel, shippingZoneModel, storeModel } = this.databaseService.repositories;
    const qty = new Map<string, number>();
    for (const l of dto.lines) if (isValidObjectId(l.variantId)) qty.set(l.variantId, (qty.get(l.variantId) ?? 0) + l.quantity);
    const variants: any[] = qty.size ? await productVariantModel.find({ _id: { $in: [...qty.keys()] }, isDelete: false }).select('productId price').lean() : [];
    const products: any[] = variants.length
      ? await productModel.find({ _id: { $in: variants.map((v) => v.productId).filter((id) => isValidObjectId(id)) }, storeId: dto.storeId, isDelete: false, status: 'active' }).select('type').lean()
      : [];
    const typeById = new Map(products.map((p) => [String(p._id), p.type]));
    const lines = variants
      .filter((v) => typeById.has(String(v.productId)) && typeById.get(String(v.productId)) !== 'digital')
      .map((v) => ({ productId: String(v.productId), type: 'physical', variantId: String(v._id), price: Number(v.price) || 0, quantity: qty.get(String(v._id)) ?? 1 }));

    const store: any = await storeModel.findById(dto.storeId).select('baseCurrency').lean();
    const currency = store?.baseCurrency || SHIPPING_ZONE_CURRENCY;
    if (!lines.length) return { success: true, data: { currency, rates: [] } };

    // Zones are stored with a string or an ObjectId storeId depending on how they were made.
    const ownerIds: any[] = isValidObjectId(dto.storeId) ? [dto.storeId, new Types.ObjectId(dto.storeId)] : [dto.storeId];
    const zones: any[] = await shippingZoneModel.find({ storeId: { $in: ownerIds }, isDelete: false, status: 'active' }).lean();
    const { groups } = await this.buildDeliveryGroups<(typeof lines)[number]>(lines);
    const perGroup: EstimateRate[][] = [];
    for (const [key, group] of groups) {
      const ctx = {
        subtotal: group.reduce((s, i) => s + i.price * i.quantity, 0),
        weightKg: await this.totalWeightKgForLines(group),
      };
      perGroup.push(ratesForGroup(zones.filter((z) => zoneInGroup(z, key)), zones, dto, ctx));
    }
    // Several shipping profiles are charged together at checkout, so the estimate is the cheapest option of each, added up.
    const rates = perGroup.length === 1
      ? perGroup[0]
      : perGroup.length > 1 && perGroup.every((r) => r.length)
        ? [{ name: 'Shipping', price: this.round(perGroup.reduce((s, r) => s + r[0].price, 0)) }]
        : [];
    return { success: true, data: { currency, rates } };
  }

  private resolveZoneSourceCurrency(zone: { storeId?: unknown }, storeBaseCurrency: string | null | undefined): string {
    return zone.storeId && storeBaseCurrency ? storeBaseCurrency : SHIPPING_ZONE_CURRENCY;
  }

  /** Sums `items[].totalPrice` (each still in its OWN native seller
   *  currency) by converting every line into `checkoutCurrency`
   *  individually first — never summing raw native-currency numbers across
   *  items that can belong to different-currency sellers. Uses the
   *  checkout's own already-frozen `fxSnapshots`, never a fresh live rate. */
  private convertedSubtotal(items: any[], checkoutCurrency: string, fxSnapshots: FxSnapshot[]) {
    return this.round(
      items.reduce(
        (sum, i) =>
          sum +
          this.exchangeRateService.convertWithSnapshots(
            i.totalPrice,
            i.currency ?? checkoutCurrency,
            checkoutCurrency,
            fxSnapshots ?? [],
          ),
        0,
      ),
    );
  }

  /** A seller coupon/gift-card/store-credit discount total is computed in
   *  THAT STORE'S OWN native currency (see applyCoupon's `couponStoreCurrency`
   *  and settleStoreCredit/applyGiftCard, which both sum native `item.totalPrice`)
   *  — correct for the per-store balance checks that read the PERSISTED
   *  `checkout.*DiscountTotalUSD` fields (e.g. StoreCreditService.assertCovers),
   *  so that stored value must stay native. But a buyer whose checkout
   *  currency differs from the store's (e.g. store prices in PKR, buyer pays
   *  in USD) would otherwise see this discount subtracted straight from a
   *  checkout-currency subtotal — same native-vs-checkout-currency mismatch
   *  `convertedSubtotal` exists to prevent. This converts ONLY the value
   *  returned to the frontend for display/math, never the persisted field. */
  private toCheckoutCurrency(amount: number, fromCurrency: string, checkout: { currency: string; fxSnapshots?: FxSnapshot[] | unknown }) {
    return this.round(
      this.exchangeRateService.convertWithSnapshots(
        amount,
        fromCurrency ?? checkout.currency,
        checkout.currency,
        (checkout.fxSnapshots as FxSnapshot[]) ?? [],
      ),
    );
  }

  /** Digital/physical subtotal split — used so the app can show "pay this
   *  much online now" vs "this much COD on delivery" for a mixed cart. Both
   *  numbers are read straight off `item.totalPrice`, which already has
   *  subscriber/campaign/coupon discounts baked in, so this stays correct
   *  after `applyCoupon`/`removeCoupon` mutate `items` in place. */
  private splitSubtotalsByType(items: any[]) {
    const digitalSubtotal = this.round(
      items.filter((i) => i.type === 'digital').reduce((s, i) => s + i.totalPrice, 0),
    );
    const physicalSubtotal = this.round(
      items.filter((i) => i.type === 'physical').reduce((s, i) => s + i.totalPrice, 0),
    );
    return { digitalSubtotal, physicalSubtotal };
  }

  async deleteCheckout(userId: string, checkoutId: string) {
    const { checkoutModel } = this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({
      _id: checkoutId,
      userId,
      isDelete: false,
    });
    if (!checkout) throw new BadRequestException('Checkout not found');

    if (checkout.paymentType !== null)
      throw new BadRequestException(
        'Cannot delete checkout after payment attempt',
      );

    await checkoutModel.deleteOne({ _id: checkoutId });

    return { success: true, message: 'Checkout deleted successfully' };
  }

  /**
   * Resolves the buyer's checkout currency: an explicit request-time
   * preference wins, then the buyer's saved account preference (see
   * User.currencyPreference), then 'PKR' as the last resort (Solvexo is
   * Pakistan-origin, so this matches historical behavior most closely for
   * any caller that hasn't been updated to send a preference yet). Always
   * validated against the supported-currency allow-list — never trusted
   * blindly from the client.
   */
  private async resolveCheckoutCurrency(userId: string, requested?: string | null): Promise<string> {
    // Validated against the real, dynamic admin-enabled Markets list
    // (AdminConfigService.getEnabledCurrencies), not the retired static
    // SUPPORTED_CURRENCIES array — a currency an admin enables AFTER launch
    // (beyond whatever the array happened to contain at deploy time) must be
    // checkout-able immediately, with zero code change. Found and fixed
    // while re-verifying the currency architecture — this was the one real
    // call site still gating on the old array.
    const platformCurrencies = (await this.adminConfigService.getEnabledCurrencies()).map((c) => c.code);
    if (requested) {
      if (!platformCurrencies.includes(requested)) {
        throw new BadRequestException(
          `Unsupported currency "${requested}" — must be one of: ${platformCurrencies.join(', ')}`,
        );
      }
      return requested;
    }
    const user = await this.databaseService.repositories.userModel.findById(userId).select('currencyPreference').lean();
    return (user as any)?.currencyPreference ?? 'PKR';
  }

  /** "Markets" enforcement — a store may restrict which of the platform's
   *  supported currencies its buyers can actually check out in
   *  (Store.enabledCurrencies, null/absent = every supported currency,
   *  preserving pre-existing behavior for every store that never touched
   *  this setting). Falls back to the store's own baseCurrency rather than
   *  rejecting the checkout outright — a buyer whose preference isn't
   *  accepted here still completes checkout, just priced in the store's
   *  currency instead of silently erroring. */
  private async resolveStoreCurrency(preferred: string, store: { _id?: unknown; baseCurrency?: string | null; enabledCurrencies?: string[] | null }): Promise<string> {
    let allowed: string[] = store.enabledCurrencies && store.enabledCurrencies.length > 0
      ? store.enabledCurrencies
      : (await this.adminConfigService.getEnabledCurrencies()).map((c) => c.code);
    // Plan "markets" cap — a store on a smaller plan than its saved Markets
    // list allows only gets its base currency + the extras that fit.
    if (store._id) {
      const { maxMarkets } = await this.entitlementsService.getLimits(String(store._id));
      allowed = trimToMarketsLimit(allowed, store.baseCurrency, maxMarkets);
    }
    if (allowed.includes(preferred)) return preferred;
    return store.baseCurrency && allowed.includes(store.baseCurrency) ? store.baseCurrency : allowed[0];
  }

  /** The buyer's country for market selection: the delivery address wins (Shopify decides the market from where the
   *  order ships), else the storefront-reported country (IP / country selector) for pickup and digital carts. */
  private async resolveBuyerCountry(userId: string, body: any): Promise<string | null> {
    const { addressModel } = this.databaseService.repositories;
    let address: any = null;
    if (body.addressId && isValidObjectId(String(body.addressId))) {
      address = await addressModel.findOne({ _id: String(body.addressId), userId, isDelete: false }).select('country').lean();
    }
    if (!address) address = await addressModel.findOne({ userId, isDefault: true, isDelete: false }).select('country').lean();
    return normalizeCountryCode((address as any)?.country) ?? normalizeCountryCode(body.country);
  }

  async createCheckout(userId: string, body: any = {}, userStoreId?: string | null) {
    const {
      cartModel,
      productModel,
      productVariantModel,
      addressModel,
      checkoutModel,
      storeModel,
      shippingZoneModel,
    } = this.databaseService.repositories;

    // Cart is now store-scoped (a buyer can have a separate cart per store's
    // subdomain) — without storeId this lookup would be ambiguous the moment
    // a buyer has shopped at more than one store. Resolved through
    // resolveBuyerStoreScope rather than trusting body.storeId outright — a
    // store-scoped buyer account can only ever check out their own store's
    // cart (see cart.controller.ts's use of the same helper).
    const storeId = resolveBuyerStoreScope(userStoreId, body.storeId);

    // Platform-admin per-store block (StoreService.setCustomerBlockedAdmin) —
    // independent of the buyer's platform-wide account status (that's
    // enforced upstream by the auth guard/JWT tokenVersion). A blocked buyer
    // can still browse this store, they just can't complete checkout here.
    // The lookups below do not depend on each other: they run together (each one is a trip to the database), and the
    // answers are checked in the same order as before.
    const [blockedHere, targetStore, marketLookup, localCurrencies, b2bCtx, cart] = await Promise.all([
      this.databaseService.repositories.storeCustomerMetaModel.findOne({ storeId, userId, isBlocked: true }).select('_id').lean(),
      storeModel.findById(storeId).select('baseCurrency enabledCurrencies wholesaleOnly').lean(),
      this.resolveBuyerCountry(userId, body).then(async (country) => ({ country, resolution: await this.marketsService.resolveForCheckout(storeId, country) })),
      this.marketsService.supportsLocalCurrencies(storeId),
      // Wholesale: resolved from the logged-in buyer on the server (never from the request). Null = retail rules.
      this.b2bContext ? this.b2bContext.getContext(storeId, String(userId)) : Promise.resolve(null),
      cartModel.findOne({ userId, storeId, status: 'active', isDelete: false }),
    ]);
    if (blockedHere) {
      throw new BadRequestException('You have been blocked from checking out at this store.');
    }

    // "Markets" enforcement — see resolveStoreCurrency's comment. A cart is
    // always single-store today (the marketplace-to-standalone-store
    // pivot), so this one store's enabledCurrencies is authoritative for
    // the whole checkout.
    // Shopify Markets: the buyer's country picks the store's market (delivery address first, else the country the
    // storefront reported). A buyer who explicitly chose a currency keeps it; otherwise the market's currency is the
    // default. The store's enabled-currency list (and plan cap) still has the last word.
    const buyerCountry = marketLookup.country;
    const marketResolution = marketLookup.resolution;
    if (marketResolution.blocked) {
      // Shopify: a country that is in no market can browse the store but cannot buy.
      throw new BadRequestException({
        message: "This store doesn't sell to your country or region yet.",
        code: 'MARKET_NOT_AVAILABLE',
        country: buyerCountry,
      });
    }
    const market: any = marketResolution.market;
    // Shopify: without the local-currency rail (Shopify Payments / here the Stripe Connect card rail) every buyer pays
    // in the store's own currency, whatever market or currency the browser asked for.
    const requestedCurrency = !localCurrencies && (targetStore as any)?.baseCurrency
      ? String((targetStore as any).baseCurrency)
      : body.currencyPreference
        ? await this.resolveCheckoutCurrency(userId, body.currencyPreference)
        : market?.currency ?? (await this.resolveCheckoutCurrency(userId, undefined));
    const checkoutCurrency = targetStore
      ? await this.resolveStoreCurrency(requestedCurrency, targetStore as any)
      : requestedCurrency;
    // The market's prices (rule + fixed catalog prices) only apply to a buyer paying in the market's own currency.
    const marketPricesApply = !!market && market.currency === checkoutCurrency;
    const marketRule = marketPricesApply && marketRuleChangesPrice(market.pricingRule) ? market.pricingRule : null;
    const marketFixedPrices = marketPricesApply
      ? await this.marketPricingService.fixedPricesFor(String(market._id), market.currency)
      : new Map<string, FixedMarketPrice>();
    const orderLocale = normalizeLocale(body.locale);

    if (!cart) throw new BadRequestException('Cart not found');
    if (!cart.items || cart.items.length === 0)
      throw new BadRequestException('Cart is empty');

    // agar items array diya to sirf woh, warna sab cart items
    const selectedItems: any[] =
      body.items && Array.isArray(body.items) && body.items.length > 0
        ? cart.items.filter((cartItem: any) =>
            body.items.some(
              (sel: any) =>
                sel.productId === cartItem.productId &&
                sel.variantId === cartItem.productVariantId,
            ),
          )
        : cart.items;

    if (selectedItems.length === 0)
      throw new BadRequestException('None of the provided items found in cart');

    let hasPhysical = false;

    // Cache one lookup per store — a multi-item cart from the same store
    // shouldn't re-query the store's status per item.
    const storeStatusCache = new Map<string, boolean>();
    const isStoreActive = async (storeId: string): Promise<boolean> => {
      if (!storeStatusCache.has(storeId)) {
        const store = await storeModel
          .findOne({ _id: storeId, isDelete: false })
          .select('status')
          .lean();
        storeStatusCache.set(storeId, !!store && (store as any).status === 'active');
      }
      return storeStatusCache.get(storeId)!;
    };

    // Wholesale: resolved from the logged-in buyer on the server (never from the request). Null = retail rules.
    const b2bPricedVariants = new Set<string>();
    // Event with a seat map where the chosen block has its own seat price (productId -> price of one seat).
    const seatPrices = new Map<string, number>();
    // Wholesale-only store: nobody but an approved company buyer may check out.
    if ((targetStore as any)?.wholesaleOnly && !b2bCtx) {
      throw new BadRequestException({ message: 'This store sells to approved wholesale customers only.', code: 'B2B_ONLY' });
    }

    // Pass 1: resolve product/variant and validate stock.
    const rawItems: Array<{ product: any; variant: any; cartItem: any }> = [];

    for (const cartItem of selectedItems) {
      // Re-validate quantity at purchase time (a corrupted/legacy cart row
      // must never yield a zero/negative/fractional line total).
      if (!Number.isInteger(cartItem.quantity) || cartItem.quantity < 1) {
        throw new BadRequestException(
          'Invalid quantity in cart. Please remove the item and add it again.',
        );
      }

      const product = await productModel.findOne({
        _id: cartItem.productId,
        status: 'active',
        isDelete: false,
      });
      if (!product)
        throw new BadRequestException(
          `An item in your cart is no longer available. Please remove it and try again.`,
        );

      // A wholesale buyer's quantity rule (catalog entry, falling back to the product's) is enforced in pass 2 by the B2B resolver.
      if (!b2bCtx) assertOrderQuantity(product as any, cartItem.quantity);

      if ((product as any).requiresPlan && this.membersGate) {
        await this.membersGate.assertCanBuy(String(product.storeId), String((product as any).requiresPlan), String(userId), String(product.name));
      }

      // "Name your price" products are one unit per order; the amount itself is validated where the price is set (pass 2).
      if (isPayWhatYouWant(product) && cartItem.quantity !== 1) throw new BadRequestException(`"${product.name}" can be bought one at a time.`);

      // Generated license keys: every copy bought gets its own key (and its own device limit), up to MAX_KEY_UNITS_PER_ITEM copies per order.
      if ((product as any).digital?.licenseKeys?.enabled && !(product as any).digital?.keyStock?.enabled && cartItem.quantity > MAX_KEY_UNITS_PER_ITEM) {
        throw new BadRequestException(`"${product.name}" can be bought up to ${MAX_KEY_UNITS_PER_ITEM} copies at a time.`);
      }

      // Event with a seat map: the buyer must hold one seat per ticket (held while choosing, kept while paying).
      if (this.tickets && (product as any).digital?.ticket?.enabled) {
        await this.tickets.assertSeatsHeld(String(product.storeId), String(product._id), String(userId), cartItem.quantity, product.name);
        const seatPrice = await this.tickets.seatUnitPrice(String(product.storeId), String(product._id), String(userId), cartItem.quantity);
        if (seatPrice !== null) seatPrices.set(String(product._id), seatPrice);
      }

      // Product sold from a stock of pre-loaded keys: one key per order, and never sell what could not be delivered.
      if (this.licenses && (product as any).digital?.keyStock?.enabled) {
        if (cartItem.quantity !== 1) throw new BadRequestException(`"${product.name}" can be bought one at a time.`);
        if (!(await this.licenses.availableKeys(String(product.storeId), String(product._id)))) {
          throw new BadRequestException(`"${product.name}" is out of stock right now.`);
        }
      }

      // "Limit the number of copies" (digital): refuse more than what is left.
      if ((product as any).type === 'digital' && (product as any).digital?.copiesLimit) {
        const left = await copiesLeft(this.databaseService.repositories.orderModel as any, product);
        if (left !== null && cartItem.quantity > left) {
          throw new BadRequestException(left === 0 ? `"${product.name}" is sold out.` : `Only ${left} ${left === 1 ? 'copy' : 'copies'} of "${product.name}" left.`);
        }
      }

      // Shopify catalog availability: a product the buyer's market doesn't sell can't be checked out there.
      if (!isProductAvailableInMarket(market, String(product._id))) {
        throw new BadRequestException(
          `"${product.name}" isn't available in your country or region. Please remove it from your cart.`,
        );
      }

      // The cart is store-scoped — an item whose product belongs to another
      // store can never be checked out here.
      if (product.storeId !== storeId) {
        throw new BadRequestException(
          `"${product.name}" does not belong to this store. Please remove it from your cart.`,
        );
      }

      // A seller/store can be suspended after an item was already sitting
      // in the buyer's cart — checkout must re-check store status at the
      // moment of purchase, not just at add-to-cart time.
      if (!(await isStoreActive(product.storeId))) {
        throw new BadRequestException(
          `"${product.name}" is no longer available for purchase because the seller's store is not active. Please remove it from your cart.`,
        );
      }

      const variant = await productVariantModel.findOne({
        _id: cartItem.productVariantId,
        status: 'active',
        isDelete: false,
      });
      if (!variant || String(variant.productId) !== String(product._id))
        throw new BadRequestException(
          `Variant not found: ${cartItem.productVariantId}`,
        );

      if (product.type === 'physical') {
        hasPhysical = true;
        // Checked against real availability (`stock - committedStock`) —
        // some of `stock` may already be reserved by another pending,
        // paid-but-unshipped order. See ProductVariant.committedStock.
        // A variant with allowBackorder:true (Shopify's "continue selling
        // when out of stock") never fails this pre-flight check — the real
        // atomic reserve at order-placement time (PaymentService.createOrder)
        // is the only place that decides whether it's genuinely oversold.
        if (!isPurchasableOnline(variant as any, cartItem.quantity) && !((variant as any).preorder?.enabled && preorderCanFill((variant as any).preorder))) {
          throw new BadRequestException(
            `Insufficient stock for: ${product.name}`,
          );
        }
        if (product.isBundle && (product.bundleComponents?.length ?? 0) > 0) {
          await assertBundleInStock(this.databaseService.repositories.productVariantModel, product.bundleComponents as any, cartItem.quantity, product.name, (v, q) => isPurchasableOnline(v as any, q));
        }
      }

      rawItems.push({ product, variant, cartItem });
    }

    // Batch-resolve seller name + verification badge across every distinct
    // seller in this checkout — same one-query-instead-of-N pattern used on
    // the product listing endpoints.
    const sellerIds = [
      ...new Set(rawItems.map((r) => r.product.sellerId).filter(Boolean)),
    ];
    const sellers = sellerIds.length
      ? await this.databaseService.repositories.sellerModel
          .find({ _id: { $in: sellerIds } })
          .select('name isVerified')
          .lean()
      : [];
    const sellerMap = new Map(sellers.map((s: any) => [s._id.toString(), s]));

    // Pass 2: build the checkout lines at the variant's list price (or the buyer's wholesale price).
    const b2bEntries = b2bCtx && this.b2bContext ? await this.b2bContext.loadEntries(b2bCtx, rawItems.map((r) => String(r.variant._id))) : new Map();
    const checkoutItems: any[] = [];
    const offerCtx = await loadOfferContext(this.databaseService.repositories as any, storeId);
    for (const { product, variant, cartItem } of rawItems) {
      let unitPrice = variant.price;
      let quantityOfferLabel: string | null = null;
      let quantityOfferRatio: number | null = null;
      const isGiftCardProduct = product.type === 'digital' && !!(product as any).digital?.giftCard?.enabled;
      if (isGiftCardProduct) {
        // A gift card costs exactly what it is worth: no market, wholesale or quantity price rule may move it.
        b2bPricedVariants.add(String(variant._id));
      } else if (seatPrices.has(String(product._id))) {
        // A seat block with its own price: server-side from the held seats, never from the browser. The market price rule must not move it.
        unitPrice = seatPrices.get(String(product._id))!;
        b2bPricedVariants.add(String(variant._id));
      } else if (isPayWhatYouWant(product)) {
        // The buyer's own amount, checked again against the seller's minimum. The market price rule must not move it.
        unitPrice = resolvePayWhatYouWantPrice(product, cartItem.customAmount, variant.price);
        b2bPricedVariants.add(String(variant._id));
      } else if (b2bCtx && this.b2bContext) {
        // Wholesale price, availability and quantity rule, recomputed here. A violation throws a buyer-readable 400.
        unitPrice = this.b2bContext.resolveLine(b2bCtx, b2bEntries, {
          productName: product.name, product, variantId: String(variant._id), basePrice: variant.price, quantity: cartItem.quantity,
        }).unitPrice;
        b2bPricedVariants.add(String(variant._id));
      } else {
        // Quantity offer ("2 pcs = 5% off"): recomputed here from the stored tiers, never from the browser.
        const tier = pickTier(tiersForProduct(product, offerCtx), cartItem.quantity);
        if (tier) {
          const discounted = tierUnitPrice(variant.price, tier);
          if (discounted < variant.price) { unitPrice = discounted; quantityOfferLabel = tier.label; quantityOfferRatio = discounted / variant.price; }
        }
      }

      const seller = sellerMap.get(product.sellerId?.toString());

      checkoutItems.push({
        productId: product._id.toString(),
        variantId: variant._id.toString(),
        bundleComponents: product.isBundle ? await this.snapshotBundleComponents(product.bundleComponents ?? []) : [],
        sellerId: product.sellerId,
        sellerName: seller ? seller.name : null,
        sellerVerified: seller ? !!seller.isVerified : false,
        storeId: product.storeId,
        type: product.type,
        productType: product.productType ?? null,
        name: product.name,
        image: product.images?.[0] ?? null,
        sku: variant.sku ?? null,
        options: isGiftCardProduct && cartItem.giftRecipient
          ? [...(variant.options ?? []).map((o: any) => ({ name: o.name, value: o.value })), { name: 'Gift for', value: cartItem.giftRecipient.recipientEmail }]
          : variant.options ?? [],
        licenseType: product.digital?.licenseType ?? null,
        giftCardValue: isGiftCardProduct ? variant.price : null,
        giftRecipient: isGiftCardProduct ? (cartItem.giftRecipient ?? null) : null,
        quantity: cartItem.quantity,
        // Native currency this line's price/totalPrice are denominated in —
        // the SELLING store's own currency, independent of checkoutCurrency.
        // Falls back to 'PKR' only for a legacy variant somehow still
        // missing the field despite the Phase 1 backfill.
        currency: variant.currency ?? 'PKR',
        price: unitPrice,
        totalPrice: this.round(unitPrice * cartItem.quantity),
        originalPrice: null,
        quantityOfferLabel,
        quantityOfferRatio,
      });
    }

    // Pass 2.5: the market's price rule. Lines keep their NATIVE store currency (everything downstream — seller
    // ledger, tax, shipping zones — reads `item.currency` as "the selling store's currency"); only the amount moves,
    // so converting it into the checkout currency with the frozen snapshots lands exactly on the market price.
    // Snapshots are built once here and reused below so the adjustment and the checkout total use identical rates.
    // Shopify prices and rounds ONE UNIT, then multiplies by quantity — so the line always equals the shown unit
    // price × quantity (rounding a line total gave 29.99 for three items shown at 9.99 each).
    let marketSnapshots: FxSnapshot[] | null = null;
    if (marketRule || marketFixedPrices.size > 0) {
      marketSnapshots = await this.exchangeRateService.buildSnapshots([
        ...new Set([checkoutCurrency, ...checkoutItems.map((i) => i.currency as string)]),
      ]);
      for (const item of checkoutItems) {
        const fixed = fixedPriceFor(marketFixedPrices, item.productId, item.variantId);
        if (!marketRule && !fixed) continue;
        // A wholesale price is final: the market's price rule does not stack on it.
        if (b2bPricedVariants.has(String(item.variantId))) continue;
        const unit = marketAdjustedNativeAmount(item.price, item.currency, checkoutCurrency, marketRule, marketSnapshots, fixed?.fixedPrice ?? null);
        item.price = unit;
        item.totalPrice = Math.round(unit * item.quantity * 1e6) / 1e6;
      }
    }

    // Quantity-offer lines remember the list price (after any market rule) so receipts can show "was / now".
    for (const item of checkoutItems) {
      if (item.quantityOfferLabel && item.quantityOfferRatio && item.originalPrice == null) {
        item.originalPrice = this.round(item.price / item.quantityOfferRatio);
        // What the buyer saved on this line thanks to the offer: reports count it as a discount (gross = price before it).
        item.quantityOfferDiscountUSD = this.round((item.originalPrice - item.price) * item.quantity);
      }
    }

    // Pass 3: seller's own automatic (no-code) discount (DiscountsService),
    // computed server-side, never client-supplied. Only the single best-value
    // discount per store is applied, evaluated against each discount's own
    // targeted subset of items (whole store / a set of categories / a set of products).
    const cartStoreIds = [...new Set(checkoutItems.map((i) => i.storeId))];
    let autoDiscountSavingsUSD = 0;
    const activeDiscountsByStore = await this.discountsService.getActiveDiscountsForStores(cartStoreIds);

    for (const sId of cartStoreIds) {
      // The selection rules live in discounts/auto-discount.util.ts: the cart preview uses the very same function.
      const best = await pickBestAutoDiscount({
        storeId: sId,
        candidates: activeDiscountsByStore.get(sId),
        lines: checkoutItems.filter((i) => i.storeId === sId && i.giftCardValue == null),
        round: (n) => this.round(n),
        isSegmentMember: this.customerSegments ? (segId) => this.customerSegments!.isMember(sId, segId, userId) : undefined,
        loadCategories: async (productIds) => {
          const products = await productModel.find({ _id: { $in: productIds } }).select('categoryId').lean();
          return new Map(products.map((p: any) => [String(p._id), p.categoryId]));
        },
        loadCollectionProducts: (collectionIds, productIds) => productsInCollections(this.databaseService.repositories, sId, collectionIds, productIds),
      });
      if (best) {
        this.distributeAutoDiscount(best.items, best.amount, String(best.discount._id));
        autoDiscountSavingsUSD = this.round(autoDiscountSavingsUSD + best.amount);
      }
    }

    // Checkout rules (store-owned, declarative): cart-level discounts + validation blocks. Same evaluation the cart preview uses.
    let ruleDiscountTotal = 0;
    const ruleDiscountLabels: string[] = [];
    if (this.checkoutRules) {
      for (const sId of cartStoreIds) {
        if (!(await this.checkoutRules.hasActiveRules(sId))) continue;
        const storeItems = checkoutItems.filter((i) => i.storeId === sId && i.giftCardValue == null);
        const facts = await this.checkoutRules.customerFacts(sId, userId);
        const ev = await this.checkoutRules.evaluate(sId, buildRuleContext({ lines: storeItems.map((i) => ({ productId: i.productId, quantity: i.quantity, total: i.totalPrice, type: i.type })), ...facts }));
        this.checkoutRules.throwIfBlocked(ev);
        for (const d of ev.discount.applied) {
          const eligible = d.productIds.length ? storeItems.filter((i) => d.productIds.includes(String(i.productId))) : storeItems;
          this.proportionallyDistribute(eligible, d.amount, (item, share) => {
            if (item.originalPrice == null) item.originalPrice = item.price;
            item.totalPrice = this.round(item.totalPrice - share);
            item.price = item.quantity > 0 ? this.round(item.totalPrice / item.quantity) : item.totalPrice;
          });
          ruleDiscountTotal = this.round(ruleDiscountTotal + d.amount);
          if (!ruleDiscountLabels.includes(d.label)) ruleDiscountLabels.push(d.label);
        }
      }
    }

    let defaultAddressId: string | null = null;
    // Hoisted out of the `if (hasPhysical)` block below (not just the id) —
    // the real live tax (TaxJar) and live shipping-rate (Shippo) quotes both
    // need the buyer's actual destination address (country/state/city/zip),
    // not just its id.
    let resolvedAddress: any = null;

    // Shopify local pickup: a physical cart whose chosen zone (body.shippingZoneId) is an active PICKUP zone
    // of one of its stores needs no delivery address at all.
    let pickupChosen = false;
    // Several delivery groups send `selections[]`; address is skipped only when EVERY chosen zone is a pickup zone.
    const pickIds = [...new Set(
      (Array.isArray(body.selections) ? body.selections.map((s: any) => s?.shippingZoneId) : [body.shippingZoneId])
        .filter((v: unknown): v is string => typeof v === 'string' && isValidObjectId(v)),
    )] as string[];
    if (hasPhysical && pickIds.length > 0) {
      const physicalIds = [...new Set(checkoutItems.filter((i) => i.type === 'physical').map((i) => i.storeId))];
      pickupChosen = (await shippingZoneModel
        .countDocuments({ _id: { $in: pickIds }, storeId: { $in: physicalIds }, zoneType: 'pickup', status: 'active', isDelete: false })) === pickIds.length;
    }

    if (hasPhysical && !pickupChosen) {
      // The buyer's explicitly chosen address (must be theirs) wins over the default one.
      let defaultAddress = body.addressId
        ? await addressModel.findOne({ _id: String(body.addressId), userId, isDelete: false })
        : null;
      if (body.addressId && !defaultAddress) throw new BadRequestException('Delivery address not found');
      if (!defaultAddress) defaultAddress = await addressModel.findOne({ userId, isDefault: true, isDelete: false });

      // Buyers aren't required to flag an address as default when saving
      // one, so a buyer with addresses but no explicit default would
      // otherwise be blocked from checking out entirely. Fall back to the
      // oldest saved address and promote it, repairing the missing-default
      // data so subsequent lookups (address list, getDefaultAddress) agree.
      if (!defaultAddress) {
        defaultAddress = await addressModel.findOne({ userId, isDelete: false }).sort({ createdAt: 1 });
        if (defaultAddress) {
          defaultAddress.isDefault = true;
          await defaultAddress.save();
        }
      }

      if (!defaultAddress) throw new BadRequestException('No default address found. Please set a default address first');
      defaultAddressId = defaultAddress._id.toString();
      resolvedAddress = defaultAddress;
    }

    // FX snapshot — one entry per distinct currency actually involved (every
    // seller currency present among checkoutItems, plus the checkout
    // currency itself). Built ONCE, here, and frozen onto the Checkout
    // document below — every later calculation in THIS checkout's lifetime
    // (shipping, coupon application) must convert using these exact
    // snapshotted rates, never a fresh live lookup, so a rate change
    // mid-checkout can never silently alter what the buyer is charged.
    //
    // Shipping's real source currency (addShippingInCheckout) is that
    // store's own baseCurrency (see resolveZoneSourceCurrency). Previously
    // this unconditionally forced PKR into every physical checkout's
    // snapshot "just in case" — meaning a 100%-USD store (own USD-priced
    // zones, USD buyer) still required a fresh, non-stale PKR rate to exist,
    // or the whole checkout failed with "temporarily unavailable" even
    // though PKR was never actually going to be used. A store with no zones
    // of its own now has no shipping option at all (no admin-level PKR
    // fallback), so this PKR pre-warm only matters as a harmless no-op in
    // that case.
    let shippingCurrency: string | null = null;
    if (hasPhysical) {
      const hasOwnZones = storeId
        ? (await shippingZoneModel.countDocuments({ storeId, isDelete: false, status: 'active' })) > 0
        : false;
      shippingCurrency = hasOwnZones && targetStore?.baseCurrency ? targetStore.baseCurrency : SHIPPING_ZONE_CURRENCY;
    }
    const involvedCurrencies = [
      ...new Set([
        checkoutCurrency,
        ...checkoutItems.map((i) => i.currency),
        ...(shippingCurrency ? [shippingCurrency] : []),
      ]),
    ];
    const builtSnapshots = await this.exchangeRateService.buildSnapshots(involvedCurrencies);
    // Keep the exact rates the market adjustment used (same currencies, possibly built a moment earlier).
    const fxSnapshots = marketSnapshots
      ? builtSnapshots.map((s) => marketSnapshots!.find((m) => m.currency === s.currency) ?? s)
      : builtSnapshots;

    // Each line is converted from ITS OWN seller currency into the checkout
    // currency individually, THEN summed — never summed raw across
    // different native currencies. This is the direct fix for the
    // hazard confirmed in the Phase 0 audit (a PKR-priced line must never
    // be treated as a same-scale USD figure).
    const subtotal = this.convertedSubtotal(checkoutItems, checkoutCurrency, fxSnapshots);

    // Three tiers, per store, in priority order: (1) a real live tax quote
    // (TaxJar, via TaxService — whichever real US/EU/UK/etc. jurisdiction
    // rules actually apply, looked up live from the buyer's own destination
    // address) when that store has connected its own TaxJar account;
    // (2) a manual per-destination rate from `Store.taxRegions` (Shopify-
    // "Tax regions"-style — country+state match, then country-only match)
    // when the buyer's resolved address matches one; (3) the store's single
    // flat `Store.taxRate` — the original, always-available fallback.
    // Computed once per distinct store (never per line item, since a
    // multi-seller cart can have stores with different tax rates/providers),
    // using that store's own item subtotal, converted into the checkout
    // currency the same per-item way `convertedSubtotal` does.
    //
    // Known, disclosed limitation of the live-tax quote: it's computed
    // BEFORE the shipping zone/rate is chosen (a later step — see
    // `selectShippingZone` below), so it quotes tax on the item subtotal
    // only, not "subtotal + shipping" — some US states tax shipping too,
    // which this doesn't yet capture. Still strictly more accurate than the
    // flat-rate fallback for every store that connects it.
    const taxRateStoreIds = [...new Set(checkoutItems.map((i) => i.storeId))];
    const taxRateStores = await this.databaseService.repositories.storeModel
      .find({ _id: { $in: taxRateStoreIds } })
      .select('taxRate taxRegions taxPricesIncludeTax taxOverrides taxRegistered digitalEuVat')
      .lean();
    const taxCfgByStore = new Map<string, StoreTaxConfig>(taxRateStores.map((s: any) => [String(s._id), s as StoreTaxConfig]));
    // Per-item tax context: variant "charge tax" flag + category / collections (for Shopify-style tax overrides).
    const taxCtx = await this.buildTaxItemContexts(checkoutItems, taxCfgByStore);

    // `taxAmount` = tax ADDED on top of the prices (what checkoutTotal adds); `includedTaxAmount` = tax already
    // INSIDE tax-inclusive prices (extracted, never added). Rate per item: not taxable -> 0, else matching tax
    // override, else region rate, else flat Store.taxRate (see tax/tax-rules.util.ts). A live TaxJar quote is always
    // added on top and ignores overrides/inclusive mode (TaxJar owns the jurisdiction rules), but still skips
    // non-taxable items.
    const exemptStores = await taxExemptStoreIds(this.databaseService.repositories.storeCustomerMetaModel, userId, taxRateStoreIds);
    let taxAmount = 0;
    let includedTaxAmount = 0;
    const toCheckoutCcy = (amount: number, item: any) => this.exchangeRateService.convertWithSnapshots(
      amount, item.currency ?? checkoutCurrency, checkoutCurrency, fxSnapshots ?? [],
    );
    for (const sid of taxRateStoreIds) {
      const cfg = taxCfgByStore.get(sid) ?? {};
      const storeItems = checkoutItems.filter((item: any) => item.storeId === sid);
      // A seller who is not tax-registered collects no tax at all (rates stay saved for when they register).
      // A seller who is not tax-registered, or a tax-exempt wholesale company, is charged no tax (rates stay saved).
      if (isTaxCollectionOff(cfg as any) || exemptStores.has(String(sid)) || (b2bCtx?.taxExempt && sid === storeId)) {
        for (const item of storeItems) { item.taxUSD = 0; item.includedTaxUSD = 0; }
        continue;
      }
      const included = pricesIncludeTaxFor(cfg, resolvedAddress);
      const taxableItems = storeItems.filter((i: any) => taxCtx.get(i)?.taxable !== false);
      const taxableSubtotal = taxableItems.reduce((sum: number, i: any) => sum + toCheckoutCcy(i.totalPrice, i), 0);

      const live = resolvedAddress && taxableSubtotal > 0
        ? await this.taxService.calculateLiveTax(sid, {
            amount: taxableSubtotal,
            shipping: 0,
            currency: checkoutCurrency,
            toCountry: resolvedAddress.country ?? null,
            toState: resolvedAddress.state ?? null,
            toZip: resolvedAddress.zipCode ?? null,
            toCity: resolvedAddress.city ?? null,
          })
        : null;

      for (const item of storeItems) { item.taxUSD = 0; item.includedTaxUSD = 0; }
      if (live) {
        // This store's tax (checkoutCurrency) spread across ITS taxable items by price share, stamped in the
        // item's own native currency — what lets the tax reach the placed Order/SellerOrder (CheckoutItem.taxUSD).
        const storeTax = live.taxAmount;
        taxAmount += storeTax;
        const storeCurrency = storeItems[0].currency ?? checkoutCurrency;
        const storeTaxNative = this.exchangeRateService.convertWithSnapshots(storeTax, checkoutCurrency, storeCurrency, fxSnapshots ?? []);
        const taxableNative = taxableItems.reduce((sum: number, i: any) => sum + i.totalPrice, 0);
        if (storeTax > 0 && taxableNative > 0) {
          for (const item of taxableItems) item.taxUSD = this.round((item.totalPrice / taxableNative) * storeTaxNative);
        }
        continue;
      }
      for (const item of storeItems) {
        // "EU and UK VAT on digital goods": a download has no delivery address, so the buyer's country decides.
        const vatCountry = (cfg as any).digitalEuVat && item.type === 'digital' ? normalizeCountryCode(resolvedAddress?.country) ?? buyerCountry : null;
        const vatAddress = vatCountry ? { country: vatCountry, state: resolvedAddress?.state ?? null } : null;
        const rate = vatAddress
          ? digitalVatRate(cfg, vatCountry!, vatAddress, taxCtx.get(item) ?? {})
          : resolveItemTaxRate(cfg, resolvedAddress, taxCtx.get(item) ?? {});
        const split = splitLineTax(item.totalPrice, rate, vatAddress ? pricesIncludeTaxFor(cfg, vatAddress) : included);
        item.taxUSD = split.added;
        item.includedTaxUSD = split.included;
        taxAmount += toCheckoutCcy(split.added, item);
        includedTaxAmount += toCheckoutCcy(split.included, item);
      }
    }
    taxAmount = this.round(taxAmount);
    includedTaxAmount = this.round(includedTaxAmount);
    const totalAmount = this.checkoutTotal(subtotal, { taxAmount });

    // Client-reported attribution — a mobile app has no meaningful
    // Referer/UTM headers, so this can only ever be as good as what the app
    // itself reports (e.g. "opened via a shared product link"). Unknown or
    // invalid values fall back to 'other' rather than being rejected.
    const validAttributionSources = [
      'marketplace_search',
      'direct_link',
      'social_media',
      'email',
      'other',
    ];
    const attributionSource = validAttributionSources.includes(
      body.attributionSource,
    )
      ? body.attributionSource
      : 'other';

    const checkout = await checkoutModel.create({
      userId,
      addressId: defaultAddressId,
      currency: checkoutCurrency,
      marketId: market?._id ? String(market._id) : null,
      marketCountry: buyerCountry,
      locale: orderLocale,
      fxSnapshots,
      items: checkoutItems,
      shippingZoneId: null,
      paymentType: null,
      paymentMethodId: null,
      subtotal,
      shippingFee: 0,
      taxAmount,
      includedTaxAmount,
      campaignDiscountTotalUSD: 0, // platform sale campaigns no longer exist; the field stays for old data
      autoDiscountTotalUSD: autoDiscountSavingsUSD,
      ruleDiscountTotal,
      ruleDiscountLabels,
      totalAmount,
      status: 'pending',
      attributionSource,
      attributedBannerId: body.attributedBannerId ?? null,
      attributedStoreBannerId: body.attributedStoreBannerId ?? null,
      attributedAffiliateCode: body.attributedAffiliateCode ?? null,
      b2b: b2bCtx && this.b2bContext ? this.b2bContext.snapshot(b2bCtx, body.poNumber) : null,
      expiredAt: new Date(Date.now() + 30 * 60 * 1000),
      isDelete: false,
    });

    // A gift card can be paid on delivery / by transfer like anything else: its code only goes out once the order is paid.
    const hasDigital = checkoutItems.some((i) => i.type === 'digital' && i.giftCardValue == null);

    // Per-seller COD opt-out (Store.codEnabled) — 'cash_on_delivery' and
    // 'split' (which settles its physical portion via COD on delivery, see
    // PaymentService.initiatePayment) are only offered here if EVERY store
    // with a physical item in this cart still allows COD. This is the
    // offer-time mirror of the enforcement already done at commit-time in
    // PaymentService.codPayment/initiatePayment — without it, a buyer could
    // pick COD/split for a cart containing a COD-disabled store's items and
    // only find out it's rejected on the last checkout step.
    const physicalStoreIds = [
      ...new Set(checkoutItems.filter((i) => i.type === 'physical').map((i) => i.storeId)),
    ];
    const bankStoreIds = [...new Set(checkoutItems.map((i) => i.storeId))];
    const cardStoreIds = [...new Set(checkoutItems.map((i) => i.storeId))];
    // These lookups do not depend on each other, so they run together: every one of them is a separate trip to the
    // database, and waiting for them one after another is what made the checkout slow to open.
    const [codStores, bankEnabledCount, manualPaymentOn, enabledCurrencies, connectAccount, codVerdict] = await Promise.all([
      hasPhysical
        ? this.databaseService.repositories.storeModel.find({ _id: { $in: physicalStoreIds } }).select('codEnabled').lean()
        : Promise.resolve(null),
      this.databaseService.repositories.storeIntegrationModel.countDocuments({
        storeId: { $in: bankStoreIds }, type: 'payment', provider: 'bank_transfer', isEnabledForCheckout: true,
      }),
      this.adminConfigService.isManualPaymentEnabled(),
      this.adminConfigService.getEnabledCurrencies(),
      cardStoreIds.length === 1 ? this.stripeConnectService.getEligibleConnectAccountForStore(cardStoreIds[0]) : Promise.resolve(null),
      this.codProtection ? this.codProtection.evaluateCheckout(checkout, userId).catch(() => null) : Promise.resolve(null),
    ]);
    const codEligible = codStores ? (codStores as any[]).every((s: any) => s.codEnabled !== false) : true;

    // Manual bank-transfer (Pakistan track — pay into the SELLER's own bank
    // account, upload proof, the seller approves it) is a Stripe-equivalent alternative, not a COD
    // substitute — it's offered alongside 'stripe' whenever an admin has it
    // enabled, regardless of digital/physical mix. Admin-config-gated so it
    // can be turned off platform-wide without a deploy.
    // Also requires EVERY store in the cart to have its own bank-transfer integration connected AND enabled
    // (same condition ManualPaymentsService.getBankDetails enforces) — otherwise the buyer is offered a dead option.
    const manualTransferEnabled = manualPaymentOn && bankEnabledCount === bankStoreIds.length;
    const withManualTransfer = (methods: string[]) =>
      manualTransferEnabled ? [...methods, 'manual_bank_transfer'] : methods;

    // 'stripe' (and 'split', which routes its digital portion through the
    // same Stripe charge) is dropped once this checkout's own currency has
    // already been learned as Stripe-unsupported (see PaymentService
    // .initiatePayment's catch block, which sets this the first time Stripe
    // itself rejects that currency) — never guessed upfront, and never
    // applied if it would leave the buyer with zero payment methods at all
    // (better to let a genuinely rare, already-exhausted case reach Stripe's
    // own clear error than block checkout outright).
    const stripeCurrencySupport = enabledCurrencies.find((c) => c.code === checkout.currency)?.stripeCardPaymentSupported;
    const withoutUnsupportedStripe = (methods: string[]) => {
      if (stripeCurrencySupport !== false) return methods;
      const filtered = methods.filter((m) => m !== 'stripe' && m !== 'split');
      return filtered.length > 0 ? filtered : methods;
    };

    // Shopify rule: a store with no payment provider can't take cards. Online
    // card payment ('stripe', and 'split' which charges its digital part the
    // same way) goes ONLY to the seller's own connected account, so it is
    // offered only for a single-store checkout whose seller has an eligible
    // Connect account — never as a fallback onto the platform's own account.
    // Unlike the unsupported-currency filter above this is NOT relaxed when it
    // would leave nothing: with no card provider, COD/bank transfer/the
    // store's own gateways are the real options (and "none" is a real state).
    const cardAvailable = cardStoreIds.length === 1 && !!connectAccount;
    const withoutCardIfNoProvider = (methods: string[]) => stripCardMethodsIfNoProvider(methods, cardAvailable);
    const withoutBlockedCod = (methods: string[]) => (codVerdict?.evaluation.decision === 'block_cod' ? methods.filter((m) => m !== 'cash_on_delivery' && m !== 'split') : methods);

    return {
      success: true,
      message: 'Checkout created successfully',
      data: {
        checkout,
        // A mixed cart can either pay everything online ('stripe') or split
        // it — digital online now, physical via COD on delivery ('split').
        // Digital-only carts never get COD; physical-only carts keep both
        // 'stripe' and 'cash_on_delivery' as before — unless COD isn't
        // eligible (see codEligible above), in which case 'stripe' (pay
        // everything online) is always the safe fallback.
        // Wholesale companies: narrowed by the company's allow-list, plus payment terms when they have them (single store only).
        allowedPaymentMethods: await this.applyPaymentRules(checkout, userId, cardStoreIds, withoutBlockedCod(filterPaymentMethodsForB2B(withoutCardIfNoProvider(withoutUnsupportedStripe(
          hasDigital
            ? withManualTransfer(hasPhysical && codEligible ? ['stripe', 'split'] : ['stripe'])
            : withManualTransfer(codEligible ? ['stripe', 'cash_on_delivery'] : ['stripe']),
        )), (checkout as any).b2b, cardStoreIds.length === 1))),
        cardPaymentAvailable: cardAvailable,
        summary: {
          subtotal,
          shippingFee: 0,
          taxAmount,
          includedTaxAmount,
          totalAmount,
          internationalDutiesNotice: hasPhysical ? await this.internationalDutiesNotice(cardStoreIds, resolvedAddress?.country) : false,
          campaignDiscountUSD: 0,
          autoDiscountUSD: autoDiscountSavingsUSD,
          ...this.splitSubtotalsByType(checkoutItems),
        },
      },
    };
  }

  /**
   * Shopify delivery groups: the physical lines of a checkout/cart split by the product's shipping profile
   * (unset / deleted / foreign profile => General). A store that never created a profile always has ONE group.
   * Lines without `type` (cart lines) get it from the product.
   */
  private async buildDeliveryGroups<T extends { productId: string; type?: string | null }>(
    lines: T[],
  ): Promise<{ groups: Map<string, T[]>; names: Map<string, string> }> {
    const { productModel, shippingProfileModel } = this.databaseService.repositories;
    const ids = [...new Set(lines.map((l) => String(l.productId)).filter((id) => isValidObjectId(id)))];
    const products: any[] = ids.length
      ? await productModel.find({ _id: { $in: ids } }).select('type storeId shippingProfileId').lean()
      : [];
    const profileIds = [...new Set(products.map((p) => p.shippingProfileId).filter((v) => !!v && isValidObjectId(String(v))).map(String))];
    const live: any[] = profileIds.length
      ? await shippingProfileModel.find({ _id: { $in: profileIds }, isDelete: false, isGeneral: false }).select('storeId name').lean()
      : [];
    const liveById = new Map(live.map((p) => [String(p._id), p]));
    const typeByProduct = new Map<string, string>();
    const profileByProduct = new Map<string, string | null>();
    const liveIds = new Set<string>();
    for (const p of products) {
      typeByProduct.set(String(p._id), p.type);
      const prof = p.shippingProfileId ? liveById.get(String(p.shippingProfileId)) : null;
      // A profile only applies to products of its own store.
      if (prof && String(prof.storeId) === String(p.storeId)) {
        profileByProduct.set(String(p._id), String(prof._id));
        liveIds.add(String(prof._id));
      }
    }
    const typed = lines.map((l) => ({ ...l, type: l.type ?? typeByProduct.get(String(l.productId)) ?? 'physical' }));
    const groups = groupItemsByProfile(typed, profileByProduct, liveIds) as Map<string, T[]>;
    const names = new Map<string, string>();
    for (const id of liveIds) names.set(id, liveById.get(id)?.name ?? 'Shipping profile');
    return { groups, names };
  }

  async addShippingInCheckout(userId: string, body: any) {
    const { checkoutId, shippingZoneId, liveRateId } = body;
    // New (Shopify delivery groups): one selected rate per shipping-profile group.
    const rawSelections: ShippingSelection[] | null = Array.isArray(body.selections) ? body.selections : null;

    if (!checkoutId) throw new BadRequestException('checkoutId is required');
    if (!shippingZoneId && !liveRateId && !(rawSelections && rawSelections.length))
      throw new BadRequestException('shippingZoneId is required');

    const { checkoutModel, shippingZoneModel } =
      this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({
      _id: checkoutId,
      userId,
      isDelete: false,
    });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed')
      throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'expired')
      throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, {
        status: 'expired',
      });
      throw new BadRequestException('Checkout has expired');
    }

    const storeIdsInCheckout = [
      ...new Set((checkout.items as any[]).map((i) => i.storeId)),
    ];

    // Delivery groups by shipping profile. One group (the common case, and every store without custom profiles)
    // behaves exactly like the original single-pick flow; several groups need one pick each.
    const { groups } = await this.buildDeliveryGroups((checkout.items as any[]).map((i) => (i.toObject ? i.toObject() : { ...i })));
    const groupKeys = groups.size === 0 ? [GENERAL_GROUP_KEY] : [...groups.keys()];
    const multiGroup = groupKeys.length > 1;

    // ── Real live carrier rate (Shippo) — a completely separate path from
    // the flat-zone one below. Only ever reachable for a single-store cart
    // (a live rate is quoted from one store's own ship-from address — see
    // ShippingRatesService.getLiveRates) with a single delivery group. The rate is ALWAYS re-verified
    // directly against Shippo here, never trusted from the client — a
    // buyer's browser could otherwise submit any amount it wants.
    let liveRate: { amount: number; currency: string; carrier: string; service: string } | null = null;
    if (liveRateId) {
      if (storeIdsInCheckout.length !== 1) {
        throw new BadRequestException('Live carrier rates are only available for a single-store checkout.');
      }
      if (multiGroup) {
        throw new BadRequestException('Live carrier rates are not available when the cart has several shipping profiles — pick one of the listed options for each group.');
      }
      if (!(await this.shippingRatesService.isLiveCheckoutRatesAllowed(storeIdsInCheckout[0]))) {
        throw new BadRequestException('Live carrier rates are not available for this store — please pick another shipping option.');
      }
      const quotedFor: any = checkout.addressId
        ? await this.databaseService.repositories.addressModel.findOne({ _id: checkout.addressId, userId, isDelete: false })
        : null;
      const verified = await this.shippingRatesService.verifyRate(
        storeIdsInCheckout[0], liveRateId,
        quotedFor ? { destination: { zip: quotedFor.zipCode, country: quotedFor.country } } : {},
      );
      if (!verified) throw new BadRequestException('This shipping rate is no longer available — please pick another option.');
      liveRate = verified;
    }

    // One selected zone per delivery group.
    const selectedZones: { groupKey: string; profileId: string | null; zone: any }[] = [];
    if (!liveRate) {
      const norm = normalizeSelections(groupKeys, { selections: rawSelections, shippingZoneId });
      if ('error' in norm) throw new BadRequestException(norm.error);
      for (const key of groupKeys) {
        const zoneId = norm.byGroup.get(key)!;
        if (!isValidObjectId(zoneId)) throw new NotFoundException('Shipping zone not found');
        const zone = await shippingZoneModel.findOne({
          _id: zoneId,
          isDelete: false,
        });
        if (!zone) throw new NotFoundException('Shipping zone not found');

        // A zone can only ever be picked for its OWN store's checkout —
        // otherwise a buyer could cherry-pick a cheaper rate belonging to a
        // completely unrelated store. There is no admin-level fallback zone
        // anymore: a zone with no store (leftover legacy data, if any) is
        // never valid to pick, same as one belonging to a different store —
        // a store with none of its own zones simply has no shipping option,
        // same as real Shopify. A zone also only belongs to ITS shipping
        // profile's group, and an inactive zone is never chargeable.
        if (
          !zone.storeId ||
          !storeIdsInCheckout.includes(String(zone.storeId)) ||
          !zoneInGroup(zone as any, key) ||
          zone.status !== 'active'
        ) {
          throw new BadRequestException('This shipping option is not available for your cart.');
        }
        selectedZones.push({ groupKey: key, profileId: key === GENERAL_GROUP_KEY ? null : key, zone });
      }
    }

    // Shopify local pickup needs no delivery address — only when EVERY group chose a pickup zone; every other option does.
    const isPickup = selectedZones.length > 0 && !addressRequired(selectedZones.map((s) => s.zone.zoneType));
    const hasPhysicalLines = (checkout.items as any[]).some((i) => i.type === 'physical');
    let deliveryAddress: any = null;
    if (!isPickup && hasPhysicalLines) {
      const { addressModel } = this.databaseService.repositories;
      deliveryAddress = checkout.addressId
        ? await addressModel.findOne({ _id: checkout.addressId, userId, isDelete: false })
        : (await addressModel.findOne({ userId, isDefault: true, isDelete: false }))
          ?? (await addressModel.findOne({ userId, isDelete: false }).sort({ createdAt: 1 }));
      if (!deliveryAddress) throw new BadRequestException('Please add a delivery address, or choose local pickup.');
      for (const s of selectedZones) {
        let covered = true;
        if (s.zone.zoneType === 'shipping' && isRestOfWorld(s.zone)) {
          const others: any[] = await this.databaseService.repositories.shippingZoneModel.find({ storeId: s.zone.storeId, isDelete: false, status: 'active' }).select('country profileId zoneType').lean();
          covered = restOfWorldCovers(deliveryAddress, countriesServedElsewhere(s.zone, others));
        } else if (s.zone.zoneType === 'shipping') {
          covered = zoneCoversAddress(s.zone, deliveryAddress);
        }
        if (!covered) {
          throw new BadRequestException('This shipping option does not deliver to your address.');
        }
        if (s.zone.zoneType !== 'local_delivery') continue;
        // Local delivery: a radius around the profile's ship-from location when it can be evaluated (both the
        // location and the buyer's address carry coordinates), else the postcode list (Shopify), else city/area.
        // The buyer's address is geocoded once (free geocoder, best effort) and saved on the address.
        if (s.zone.radiusKm != null && !(typeof deliveryAddress.latitude === 'number' && typeof deliveryAddress.longitude === 'number')) {
          const g = await geocodeAddress(deliveryAddress);
          if (g) {
            deliveryAddress.latitude = g.latitude;
            deliveryAddress.longitude = g.longitude;
            await this.databaseService.repositories.addressModel.updateOne({ _id: deliveryAddress._id }, { $set: { latitude: g.latitude, longitude: g.longitude } });
          }
        }
        const radius = radiusMatch(
          s.zone,
          s.zone.radiusKm != null ? await this.profilesService.resolveOriginCoords(String(s.zone.storeId), s.profileId) : null,
          deliveryAddress,
        );
        if (radius === false) throw new BadRequestException('This local delivery option does not cover your address.');
        if (radius === null) {
          const byPostcode = postcodeMatch(s.zone, deliveryAddress.zipCode);
          if (byPostcode === false) throw new BadRequestException('This local delivery option does not cover your postcode.');
          if (byPostcode === null && !localAreaMatch(s.zone, deliveryAddress)) {
            throw new BadRequestException('This local delivery option does not cover your area.');
          }
        }
      }
    }

    // A seller-owned zone's price is denominated in THAT store's own
    // baseCurrency — see `resolveZoneSourceCurrency`. A live rate's currency
    // comes straight from Shippo's own verified response instead.
    // Converted into this checkout's own currency using its already-frozen
    // fxSnapshots, never a fresh live rate — `ensureCurrencyInSnapshots`
    // extends the checkout's snapshot set on the fly if a zone's source
    // currency wasn't anticipated when the checkout was first created (e.g.
    // a store's own currency differing from every cart item's currency,
    // which can't happen today since items are already store-native, but is
    // a safe guard regardless of that).
    let shippingFxSnapshots: FxSnapshot[] = (checkout.fxSnapshots as any) ?? [];
    const storeCurrencyCache = new Map<string, string | null>();
    const feeByStore = new Map<string, number>();
    // Checkout rules: validation blocks + hidden delivery options, enforced here so a hidden option cannot be forced by hand.
    if (this.checkoutRules) {
      const zonesOfStore: Record<string, any[]> = {};
      for (const sid of storeIdsInCheckout) zonesOfStore[String(sid)] = await shippingZoneModel.find({ storeId: sid, isDelete: false, status: 'active' }).select('name zoneType').lean();
      await this.checkoutRules.enforceCheckout(
        { ...(checkout as any).toObject(), addressId: deliveryAddress ? String(deliveryAddress._id) : (checkout as any).addressId ?? null },
        userId, { zoneIds: selectedZones.map((s) => String(s.zone._id)), zonesOfStore },
      );
    }

    const selections: { profileId: string | null; shippingZoneId: string; fee: number; storeId: string }[] = [];

    if (liveRate) {
      shippingFxSnapshots = await this.exchangeRateService.ensureCurrencyInSnapshots(shippingFxSnapshots, liveRate.currency);
      feeByStore.set(
        storeIdsInCheckout[0],
        this.exchangeRateService.convertWithSnapshots(liveRate.amount, liveRate.currency, checkout.currency, shippingFxSnapshots),
      );
    } else {
      for (const s of selectedZones) {
        const zone = s.zone;
        const zoneStoreId = String(zone.storeId);
        if (!storeCurrencyCache.has(zoneStoreId)) {
          const zoneStore = await this.databaseService.repositories.storeModel.findById(zoneStoreId).select('baseCurrency').lean();
          storeCurrencyCache.set(zoneStoreId, (zoneStore as any)?.baseCurrency ?? null);
        }
        const zoneSourceCurrency = this.resolveZoneSourceCurrency(zone, storeCurrencyCache.get(zoneStoreId));
        shippingFxSnapshots = await this.exchangeRateService.ensureCurrencyInSnapshots(shippingFxSnapshots, zoneSourceCurrency);

        // Flat / by-weight / by-price tier / local pickup / free-over-threshold — worked out in the zone's own
        // (store) currency from this checkout's frozen FX snapshots, never from a client-sent amount.
        // One group: the whole checkout (unchanged). Several groups: only that group's own lines.
        const groupLines: any[] = multiGroup ? (groups.get(s.groupKey) ?? []) : (checkout.items as any[]);
        const subtotalInZoneCurrency = multiGroup
          ? groupLines.reduce(
              (sum, i) => sum + this.exchangeRateService.convertWithSnapshots(i.totalPrice, i.currency ?? zoneSourceCurrency, zoneSourceCurrency, shippingFxSnapshots),
              0,
            )
          : this.exchangeRateService.convertWithSnapshots(checkout.subtotal, checkout.currency, zoneSourceCurrency, shippingFxSnapshots);
        const weightKg = await this.totalWeightKgForLines(groupLines.map((i) => ({ variantId: i.variantId, quantity: i.quantity })));
        if (!meetsMinOrderAmount(zone, subtotalInZoneCurrency)) {
          throw new BadRequestException('Your order does not reach the minimum amount for this delivery option.');
        }
        const resolved = resolveZoneShippingPrice(zone, { subtotal: subtotalInZoneCurrency, weightKg });
        if (resolved == null) throw new BadRequestException('This shipping option is not available for your cart.');
        const fee = this.exchangeRateService.convertWithSnapshots(resolved, zoneSourceCurrency, checkout.currency, shippingFxSnapshots);
        feeByStore.set(zoneStoreId, (feeByStore.get(zoneStoreId) ?? 0) + fee);
        selections.push({ profileId: s.profileId, shippingZoneId: String(zone._id), fee, storeId: zoneStoreId });
      }
    }

    // A seller's own 'free_shipping' automatic discount (DiscountsService) —
    // always target:'store' (enforced at creation), so eligibility only
    // ever needs minOrderAmount checked against the whole checkout's
    // subtotal, unlike the item-level percentage/fixed/bogo discounts
    // resolved earlier in createCheckout's Pass 3.5.
    if (storeIdsInCheckout.length === 1) {
      const discountsByStore = await this.discountsService.getActiveDiscountsForStores(storeIdsInCheckout);
      const storeId = storeIdsInCheckout[0];
      const store = await this.databaseService.repositories.storeModel.findById(storeId).select('baseCurrency').lean();
      const storeCurrency = store?.baseCurrency || 'USD';
      // The threshold is in the store currency, which may not be among this checkout's own snapshots.
      shippingFxSnapshots = await this.exchangeRateService.ensureCurrencyInSnapshots(shippingFxSnapshots, storeCurrency);
      
      const freeShippingDiscount = discountsByStore.get(storeId)?.find(
        (d: any) => {
          if (d.discountType !== 'free_shipping') return false;
          if (d.minOrderAmount == null) return true;
          // Convert minOrderAmount from store currency to checkout currency for comparison
          const minInCheckoutCurrency = this.exchangeRateService.convertWithSnapshots(
            d.minOrderAmount,
            storeCurrency,
            checkout.currency,
            shippingFxSnapshots,
          );
          return checkout.subtotal >= minInCheckoutCurrency;
        },
      );
      if (freeShippingDiscount) {
        for (const k of feeByStore.keys()) feeByStore.set(k, 0);
        for (const sel of selections) sel.fee = 0;
      }
    }
    // A free-shipping discount CODE (after the automatic one): only its own store's fee, chosen countries, up to its rate limit.
    if ((checkout as any).couponFreeShipping && checkout.couponStoreId && (checkout as any).couponSourceType === 'reward_voucher') {
      const rewardStore = String(checkout.couponStoreId);
      if ((feeByStore.get(rewardStore) ?? 0) > 0) {
        feeByStore.set(rewardStore, 0);
        for (const sel of selections) if (sel.storeId === rewardStore) sel.fee = 0;
      }
    } else if ((checkout as any).couponFreeShipping && checkout.couponStoreId) {
      const code: any = await this.databaseService.repositories.couponModel
        .findOne({ storeId: checkout.couponStoreId, code: (checkout as any).couponShippingCode ?? checkout.couponCode, discountType: 'free_shipping', isDelete: false })
        .lean();
      const couponStore = String(checkout.couponStoreId);
      const fee = feeByStore.get(couponStore);
      if (code && fee != null && fee > 0) {
        const couponStoreRow: any = await this.databaseService.repositories.storeModel.findById(couponStore).select('country baseCurrency').lean();
        const feeCurrency: string = code.currency ?? couponStoreRow?.baseCurrency ?? checkout.currency;
        shippingFxSnapshots = await this.exchangeRateService.ensureCurrencyInSnapshots(shippingFxSnapshots, feeCurrency);
        const feeInCodeCurrency = this.exchangeRateService.convertWithSnapshots(fee, checkout.currency, feeCurrency, shippingFxSnapshots);
        let country: string | null = deliveryAddress?.country ?? null;
        if (!country && code.shippingCountries?.length) country = couponStoreRow?.country ?? null;
        if (freeShippingApplies(code, country, this.round(feeInCodeCurrency))) {
          feeByStore.set(couponStore, 0);
          for (const sel of selections) if (sel.storeId === couponStore) sel.fee = 0;
        }
      }
    }
    let shippingFee = 0;
    for (const f of feeByStore.values()) shippingFee += f;
    if (feeByStore.size > 1 || selections.length > 1) shippingFee = this.round(shippingFee);

    // Tax on the shipping fee (Store.taxShipping). Replaces whatever shipping tax an earlier pick left behind;
    // it is folded into the owning store's items' taxUSD so the order + ledger carry it like any item tax.
    const items = (checkout.items as any[]).map((i) => (i.toObject ? i.toObject() : { ...i }));
    for (const it of items) {
      it.taxUSD = this.round((it.taxUSD ?? 0) - (it.shippingTaxUSD ?? 0)); it.shippingTaxUSD = 0;
      it.includedTaxUSD = this.round((it.includedTaxUSD ?? 0) - (it.shippingIncludedTaxUSD ?? 0)); it.shippingIncludedTaxUSD = 0;
    }
    let shippingTax = 0;
    let shippingIncludedTax = 0;
    for (const [shipStoreId, storeFee] of feeByStore) {
      if (!(storeFee > 0) || !shipStoreId) continue;
      // Tax-inclusive store: the shipping fee already contains the tax, so it is EXTRACTED (not added to the total).
      const quote = await this.quoteShippingTax(shipStoreId, storeFee, checkout, items, deliveryAddress, shippingFxSnapshots);
      const storeItems = items.filter((i) => i.storeId === shipStoreId);
      const storeSubtotalNative = storeItems.reduce((a, i) => a + i.totalPrice, 0);
      if ((quote.added > 0 || quote.included > 0) && storeSubtotalNative > 0) {
        const toNative = (amt: number) => this.exchangeRateService.convertWithSnapshots(
          amt, checkout.currency, storeItems[0].currency ?? checkout.currency, shippingFxSnapshots,
        );
        const addedNative = toNative(quote.added);
        const includedNative = toNative(quote.included);
        for (const it of storeItems) {
          const weight = it.totalPrice / storeSubtotalNative;
          const share = this.round(weight * addedNative);
          it.shippingTaxUSD = share;
          it.taxUSD = this.round((it.taxUSD ?? 0) + share);
          const incShare = this.round(weight * includedNative);
          it.shippingIncludedTaxUSD = incShare;
          it.includedTaxUSD = this.round((it.includedTaxUSD ?? 0) + incShare);
        }
        shippingTax += quote.added;
        shippingIncludedTax += quote.included;
      }
    }
    const taxAmount = this.round((checkout.taxAmount || 0) - (checkout.shippingTaxAmount || 0) + shippingTax);
    const includedTaxAmount = this.round((checkout.includedTaxAmount || 0) - (checkout.shippingIncludedTaxAmount || 0) + shippingIncludedTax);
    const totalAmount = this.checkoutTotal(checkout.subtotal, { shippingFee, taxAmount, tipAmount: (checkout as any).tipAmount });

    let pickupLocation: { name: string | null; address: string | null; instructions: string | null } | null = null;
    if (isPickup) {
      const pickupZone = selectedZones[0].zone;
      pickupLocation = {
        name: pickupZone.name ?? 'Local pickup',
        address: pickupZone.pickupAddress ?? null,
        instructions: pickupZone.pickupInstructions ?? null,
      };
    }

    const legacyZoneId = liveRate ? null : selections[0].shippingZoneId;
    const savedSelections = liveRate ? [] : selections.map((s) => ({ profileId: s.profileId, shippingZoneId: s.shippingZoneId, fee: s.fee }));

    await checkoutModel.findByIdAndUpdate(checkoutId, {
      items,
      taxAmount,
      shippingTaxAmount: shippingTax,
      includedTaxAmount,
      shippingIncludedTaxAmount: shippingIncludedTax,
      fulfillmentMethod: isPickup ? 'pickup' : 'ship',
      pickupLocation,
      addressId: isPickup ? null : (deliveryAddress ? String(deliveryAddress._id) : checkout.addressId ?? null),
      // A live rate and a flat zone are mutually exclusive on one checkout —
      // whichever wasn't chosen is explicitly nulled out, so a buyer who
      // reselects a flat zone after trying a live rate (or vice versa) never
      // leaves a stale id from the other path behind. `shippingZoneId` mirrors the first group's pick for
      // legacy readers; `shippingSelections` carries one pick per delivery group.
      shippingZoneId: legacyZoneId,
      shippingSelections: savedSelections,
      localDelivery: !isPickup && !liveRate && selectedZones.some((s) => s.zone.zoneType === 'local_delivery'),
      localDeliveryEta: (() => { const z = selectedZones.find((s) => s.zone.zoneType === 'local_delivery'); const e = z && typeof z.zone.estimatedDeliveryTime === 'string' ? z.zone.estimatedDeliveryTime.trim().slice(0, 120) : ''; return !isPickup && !liveRate && e ? e : null; })(),
      liveShippingRateId: liveRate ? liveRateId : null,
      liveShippingCarrier: liveRate ? liveRate.carrier : null,
      liveShippingService: liveRate ? liveRate.service : null,
      shippingFee,
      totalAmount,
      // Persist the (possibly-extended) snapshot set — see
      // `ensureCurrencyInSnapshots`'s doc comment: the addition only becomes
      // part of this checkout's immutable FX history once written back here,
      // which is what lets a later refund/settlement recompute this exact
      // shipping fee from history instead of a fresh live rate.
      fxSnapshots: shippingFxSnapshots,
    });

    return {
      success: true,
      message: 'Shipping added to checkout',
      data: {
        checkoutId,
        shippingZoneId: legacyZoneId,
        shippingSelections: savedSelections,
        liveShippingRateId: liveRate ? liveRateId : null,
        shippingFee,
        taxAmount,
        shippingTaxAmount: shippingTax,
        includedTaxAmount,
        fulfillmentMethod: isPickup ? 'pickup' : 'ship',
        pickupLocation,
        subtotal: checkout.subtotal,
        totalAmount,
        internationalDutiesNotice: isPickup || !hasPhysicalLines ? false : await this.internationalDutiesNotice(storeIdsInCheckout, deliveryAddress?.country),
        ...this.splitSubtotalsByType(items),
      },
    };
  }

  /** Shopify international checkout notice (DDU): true when the physical cart ships to a country other than a
   *  store's own country and that store has not hidden the notice (Store.showDutiesNotice, default true). */
  private async internationalDutiesNotice(storeIds: string[], destinationCountry: unknown): Promise<boolean> {
    if (!destinationCountry || storeIds.length === 0) return false;
    const stores: any[] = await this.databaseService.repositories.storeModel
      .find({ _id: { $in: storeIds } }).select('country showDutiesNotice').lean();
    return stores.some((s) => shouldShowDutiesNotice(s.country, destinationCountry, s.showDutiesNotice));
  }

  /**
   * Tax on a shipping fee (checkout currency) for the store that owns the chosen option. 0 unless the store
   * enabled `taxShipping`. Uses TaxJar's live quote delta when connected, else the region/flat store rate.
   */
  private async quoteShippingTax(
    storeId: string,
    shippingFee: number,
    checkout: any,
    items: any[],
    address: any,
    fx: FxSnapshot[],
  ): Promise<{ added: number; included: number }> {
    const store: any = await this.databaseService.repositories.storeModel
      .findById(storeId)
      .select('taxRate taxRegions taxShipping taxPricesIncludeTax taxRegistered')
      .lean();
    if (!store?.taxShipping || isTaxCollectionOff(store) || checkout?.b2b?.taxExempt) return { added: 0, included: 0 };
    const exempt = await taxExemptStoreIds(this.databaseService.repositories.storeCustomerMetaModel, checkout?.userId, [storeId]);
    if (exempt.has(String(storeId))) return { added: 0, included: 0 };
    if (address?.country) {
      const storeSubtotal = items
        .filter((i) => i.storeId === storeId)
        .reduce((sum, i) => sum + this.exchangeRateService.convertWithSnapshots(i.totalPrice, i.currency ?? checkout.currency, checkout.currency, fx), 0);
      const base = { amount: storeSubtotal, toCountry: address.country ?? null, toState: address.state ?? null, toZip: address.zipCode ?? null, toCity: address.city ?? null };
      const withShip = await this.taxService.calculateLiveTax(storeId, { ...base, shipping: shippingFee });
      const without = withShip ? await this.taxService.calculateLiveTax(storeId, { ...base, shipping: 0 }) : null;
      // TaxJar quotes are always added on top (see createCheckout's tax block).
      if (withShip && without) return { added: this.round(Math.max(0, withShip.taxAmount - without.taxAmount)), included: 0 };
    }
    const rate = resolveTaxRegionRate(store.taxRegions, address) ?? store.taxRate ?? 0;
    if (pricesIncludeTaxFor(store, address)) return { added: 0, included: splitLineTax(shippingFee, rate, true).included };
    return { added: shippingTaxFromRate(shippingFee, rate, true), included: 0 };
  }

  // Buyer-facing (checkout zone picker) — only ever `status:'active'` zones,
  // unlike the seller's own management view (ShippingZonesService.listForSeller),
  // which intentionally shows everything so a seller can see/toggle inactive
  // rows too. Scoped strictly to `storeId`'s own zones — no admin-level
  // platform-wide fallback anymore, so a store with none of its own active
  // zones simply gets an empty list here (the frontend shows "no shipping
  // method available", same as real Shopify), rather than silently charging
  // a rate the seller never set.
  //
  // `displayCurrency` — the frontend's already-resolved checkout currency
  // (buyer preference / store's own currency before a real Checkout exists
  // to read `.currency` off of). Each returned zone's `shippingPrice` is
  // converted (live rate, display-only) into it so the number the buyer sees
  // in the picker matches what `addShippingInCheckout` will actually charge.
  // A per-zone conversion failure (e.g. a momentarily stale FX rate) falls
  // back to the raw price rather than breaking the whole list — this is a
  // display convenience, not the actual charge, which is always recomputed
  // safely at `addShippingInCheckout` time regardless.
  // Explicit return type — the real fix for a `nest build` failure
  // ("inferred type ... exceeds the maximum length the compiler will
  // serialize"): this method's branches return `data` as an empty array
  // literal, a raw Mongoose document array, and a spread-merged plain-object
  // array, and inference across all three (each carrying Mongoose's own
  // Document type machinery) produced a type too large for the declaration
  // emitter to write out. `data: any[]` matches this method's own genuinely
  // loose, already-existing shape (already spreads `.toObject()` results and
  // casts through `any` internally) — not a behavior change, just tells the
  // compiler what to expect instead of inferring it from the branches.
  async getShippingZones(storeId?: string, displayCurrency?: string, userId?: string | null): Promise<{ message: string; data: any[]; groups: { groupKey: string; profileId: string | null; name: string }[] }> {
    try {
      if (!storeId) {
        return { message: 'Shipping zones fetched successfully', data: [], groups: [] };
      }

      const shippingZoneModel =
        this.databaseService.repositories.shippingZoneModel;

      const ownZones = await shippingZoneModel
        .find({ storeId, isDelete: false, status: 'active' })
        .sort({ createdAt: -1 });
      if (ownZones.length === 0) {
        return { message: 'Shipping zones fetched successfully', data: [], groups: [] };
      }

      const store = await this.databaseService.repositories.storeModel
        .findById(storeId)
        .select('baseCurrency')
        .lean();
      const sourceCurrency = (store as any)?.baseCurrency || SHIPPING_ZONE_CURRENCY;

      // Cart context (store currency) so weight/price-tier zones quote the tier that really applies.
      // One delivery group (the usual case): the whole cart, exactly as before. Several shipping-profile
      // groups: each group's own subtotal/weight, and only that group's profile zones are offered for it.
      let ctx = { subtotal: 0, weightKg: 0 };
      let cartGroupKeys: string[] | null = null;
      const ctxByGroup = new Map<string, { subtotal: number; weightKg: number }>();
      let groupNames = new Map<string, string>();
      if (userId) {
        const cart: any = await this.databaseService.repositories.cartModel
          .findOne({ userId, storeId, status: 'active', isDelete: false }).lean();
        if (cart?.items?.length) {
          ctx = {
            subtotal: cart.items.reduce((s: number, i: any) => s + (i.price ?? 0) * (i.quantity ?? 1), 0),
            weightKg: await this.totalWeightKgForLines(cart.items.map((i: any) => ({ variantId: i.productVariantId, quantity: i.quantity }))),
          };
          const built = await this.buildDeliveryGroups<any>(cart.items);
          groupNames = built.names;
          cartGroupKeys = built.groups.size === 0 ? [GENERAL_GROUP_KEY] : [...built.groups.keys()];
          if (built.groups.size > 1) {
            for (const [key, lines] of built.groups) {
              ctxByGroup.set(key, {
                subtotal: lines.reduce((s: number, i: any) => s + (i.price ?? 0) * (i.quantity ?? 1), 0),
                weightKg: await this.totalWeightKgForLines(lines.map((i: any) => ({ variantId: i.productVariantId, quantity: i.quantity }))),
              });
            }
          }
        }
      }
      const originCoords = new Map<string, { latitude: number; longitude: number } | null>();
      const data = (await Promise.all(ownZones.map(async (z) => {
        const plain: any = z.toObject ? z.toObject() : z;
        const groupKey = plain.profileId ? String(plain.profileId) : GENERAL_GROUP_KEY;
        if (cartGroupKeys && !cartGroupKeys.includes(groupKey)) return null; // another profile's rate — not for this cart
        const zoneCtx = ctxByGroup.get(groupKey) ?? ctx;
        const price = resolveZoneShippingPrice(plain, zoneCtx);
        if (userId && !meetsMinOrderAmount(plain, zoneCtx.subtotal)) return null; // below this option's minimum order
        if (price == null) return null; // weight/price zone with no tier covering this cart — not offered
        const extra: Record<string, unknown> = { profileId: plain.profileId ?? null, groupKey };
        // Worked out from every zone, also ones hidden from this cart, so the buyer is offered exactly what checkout accepts.
        if (isRestOfWorld(plain)) extra.excludedCountries = countriesServedElsewhere(plain, ownZones as any[]);
        if (plain.zoneType === 'local_delivery' && plain.radiusKm != null) {
          if (!originCoords.has(groupKey)) {
            originCoords.set(groupKey, await this.profilesService.resolveOriginCoords(storeId, groupKey === GENERAL_GROUP_KEY ? null : groupKey));
          }
          const c = originCoords.get(groupKey);
          extra.originLatitude = c?.latitude ?? null;
          extra.originLongitude = c?.longitude ?? null;
        }
        if (!displayCurrency || displayCurrency === sourceCurrency) return { ...plain, ...extra, shippingPrice: price };
        try {
          return { ...plain, ...extra, shippingPrice: await this.exchangeRateService.convert(price, sourceCurrency, displayCurrency) };
        } catch {
          return { ...plain, ...extra, shippingPrice: price };
        }
      }))).filter(Boolean) as any[];

      // Delivery groups of this request: the cart's groups, or (no cart) the groups that have zones.
      const keys = cartGroupKeys ?? [...new Set(data.map((z: any) => z.groupKey as string))];
      const missingNames = keys.filter((k) => k !== GENERAL_GROUP_KEY && !groupNames.has(k));
      if (missingNames.length > 0) {
        const rows: any[] = await this.databaseService.repositories.shippingProfileModel
          .find({ _id: { $in: missingNames.filter((k) => isValidObjectId(k)) }, storeId, isDelete: false }).select('name').lean();
        for (const r of rows) groupNames.set(String(r._id), r.name);
      }
      const groups = keys.map((k) => ({
        groupKey: k,
        profileId: k === GENERAL_GROUP_KEY ? null : k,
        name: k === GENERAL_GROUP_KEY ? 'General' : groupNames.get(k) ?? 'Shipping',
      }));
      return { message: 'Shipping zones fetched successfully', data: await this.applyShippingRulesToZones(storeId, userId, data), groups };
    } catch (error) {
      throw error;
    }
  }

  /**
   * Real live carrier rates (DHL/FedEx/UPS/USPS/etc., via the store's own
   * connected Shippo account) for the buyer's current cart + saved address —
   * an ADDITIONAL option alongside the existing flat `getShippingZones` list,
   * never a replacement: returns `data: null` (not an error) whenever a live
   * quote genuinely isn't available (store hasn't connected Shippo, buyer has
   * no saved address yet, cart is empty, or the provider is unreachable), so
   * the frontend simply shows only the flat zone list in that case — exactly
   * today's behavior for every store that never connects this.
   */
  async getLiveShippingRates(userId: string, storeId: string, addressId?: string) {
    const { cartModel, addressModel, productVariantModel } = this.databaseService.repositories;

    // Store's plan doesn't include live calculated rates — buyers just see
    // the flat per-zone rates, same as a store that never connected Shippo.
    if (!(await this.shippingRatesService.isLiveCheckoutRatesAllowed(storeId))) {
      return { success: true, data: null };
    }

    // Quote for the address the buyer chose; the default one only when none was named.
    let address = addressId && isValidObjectId(addressId)
      ? await addressModel.findOne({ _id: addressId, userId, isDelete: false }).lean()
      : await addressModel.findOne({ userId, isDefault: true, isDelete: false }).lean();
    if (!address && !addressId) {
      address = await addressModel.findOne({ userId, isDelete: false }).sort({ createdAt: 1 }).lean();
    }
    if (!address) return { success: true, data: null };

    const cart = await cartModel.findOne({ userId, storeId, status: 'active', isDelete: false }).lean();
    if (!cart || !(cart as any).items?.length) return { success: true, data: null };

    // Live carrier quotes are single-group only; the quote ships from the profile's first origin location
    // (falling back to the Shippo integration's own origin address, unchanged).
    const { groups } = await this.buildDeliveryGroups<any>((cart as any).items);
    if (groups.size > 1) return { success: true, data: null };
    const groupKey = groups.size === 1 ? [...groups.keys()][0] : GENERAL_GROUP_KEY;
    const profileOrigin = await this.profilesService.resolveOrigin(storeId, groupKey === GENERAL_GROUP_KEY ? null : groupKey);

    const variantIds: string[] = [...new Set((cart as any).items.map((i: any) => i.productVariantId).filter(Boolean) as string[])];
    const variants = await productVariantModel.find({ _id: { $in: variantIds } }).select('shippingWeight length width height').lean();
    const weightByVariant = new Map(variants.map((v: any) => [String(v._id), v.shippingWeight]));
    // Shopify packs by each item's own dimensions into the smallest saved package that holds the cart.
    const dimsByVariant = new Map(variants.map((v: any) => [String(v._id), v]));
    const packItems = (cart as any).items.map((item: any) => {
      const v: any = dimsByVariant.get(item.productVariantId);
      return {
        lengthCm: v?.length ?? null, widthCm: v?.width ?? null, heightCm: v?.height ?? null,
        weightKg: this.shippingRatesService.unitWeightKg(v?.shippingWeight ?? null),
        quantity: item.quantity ?? 1,
      };
    });

    const totalWeightKg = this.shippingRatesService.computeTotalWeightKg(
      (cart as any).items.map((item: any) => ({
        shippingWeight: weightByVariant.get(item.productVariantId) ?? null,
        quantity: item.quantity ?? 1,
      })),
    );

    const rates = await this.shippingRatesService.getLiveRates(
      storeId,
      {
        name: (address as any).recipientName,
        street1: (address as any).addressLine1,
        street2: (address as any).addressLine2 ?? undefined,
        city: (address as any).city,
        state: (address as any).state,
        zip: (address as any).zipCode,
        country: (address as any).country ?? '',
        phone: (address as any).phoneNumber ?? undefined,
      },
      totalWeightKg,
      {
        packItems,
        ...(profileOrigin
          ? {
              originOverride: {
                name: profileOrigin.name, street1: profileOrigin.street1, street2: profileOrigin.street2, city: profileOrigin.city,
                state: profileOrigin.state, zip: profileOrigin.zip, country: profileOrigin.country, phone: profileOrigin.phone,
              },
            }
          : {}),
      },
    );

    return { success: true, data: rates };
  }

  /** Validates a seller-created coupon against this checkout and, if valid,
   *  distributes its discount across only the items belonging to the
   *  coupon's own store (a coupon never discounts another seller's items in
   *  a mixed-store cart). Replacing an already-applied coupon reverts the
   *  old one first so discounts never compound. */
  /** True when this buyer already has a (not deleted) order that used this coupon code at this store. */
  private async hasUsedCouponBefore(userId: string, coupon: any): Promise<boolean> {
    const filter: any = { userId, $or: [{ couponCode: coupon.code }, { couponCodes: coupon.code }], isDelete: false };
    if (coupon.storeId) filter['sellerOrders.storeId'] = String(coupon.storeId);
    return !!(await (this.databaseService.repositories as any).orderModel.exists(filter));
  }

  /** Remembers that a buyer was refused with this coupon (the seller sees a warning); never blocks the buyer's error. */
  private async couponFailed(coupon: any, message: string): Promise<BadRequestException> {
    try {
      await this.databaseService.repositories.couponModel.updateOne({ _id: coupon._id }, { $inc: { failedAttempts: 1 }, $set: { lastFailedAt: new Date(), lastFailReason: message } });
    } catch { /* a counter must never hide the real error */ }
    return new BadRequestException(message);
  }

  /** Product and collection facts a targeted code needs, for this cart's lines. */
  private async loadCouponTargets(coupon: any, lines: any[]): Promise<{ products: TargetProduct[]; collections: TargetCollection[] }> {
    const collectionIds = [
      ...(coupon.appliesTo === 'collections' ? coupon.collectionIds ?? [] : []),
      ...(coupon.discountType === 'bogo' && coupon.getAppliesTo === 'collections' ? coupon.getCollectionIds ?? [] : []),
    ];
    const productIds = [...new Set(lines.map((i) => String(i.productId)))];
    if (collectionIds.length === 0) return { products: productIds.map((id) => ({ id })), collections: [] };
    const [products, collections] = await Promise.all([
      this.databaseService.repositories.productModel.find({ _id: { $in: productIds } }).select(`categoryId subCategoryId tags name ${RULE_PRODUCT_FIELDS}`).lean(),
      this.databaseService.repositories.collectionModel.find({ _id: { $in: collectionIds }, storeId: coupon.storeId, isDelete: false }).select('type productIds rules').lean(),
    ]);
    const facts: TargetProduct[] = (products as any[]).map((p) => ({ id: String(p._id), categoryId: p.categoryId, subCategoryId: p.subCategoryId, tags: p.tags, name: p.name, vendor: p.vendor, merchantType: p.merchantType }));
    await attachRuleVariants(this.databaseService.repositories.productVariantModel, facts.map((f) => ({ id: f.id, facts: f })), collections as any[]);
    return { products: facts, collections: collections as any[] };
  }

  /** Price the already-chosen delivery option again (a free-shipping code was added or removed). Null = none chosen yet. */
  private async repriceShipping(userId: string, checkoutId: string) {
    const fresh: any = await this.databaseService.repositories.checkoutModel.findOne({ _id: checkoutId, userId, isDelete: false });
    if (!fresh) return null;
    const selections = (fresh.shippingSelections ?? []).map((s: any) => ({ profileId: s.profileId ?? null, shippingZoneId: s.shippingZoneId }));
    if (fresh.liveShippingRateId) return this.addShippingInCheckout(userId, { checkoutId, liveRateId: fresh.liveShippingRateId });
    if (selections.length) return this.addShippingInCheckout(userId, { checkoutId, selections });
    if (fresh.shippingZoneId) return this.addShippingInCheckout(userId, { checkoutId, shippingZoneId: fresh.shippingZoneId });
    return null;
  }

  /** Re-prices delivery after a discount change and, if that fails, puts the checkout back exactly as it was. */
  private async repriceShippingOrRestore(userId: string, checkoutId: string, before: any) {
    try {
      return await this.repriceShipping(userId, checkoutId);
    } catch (e) {
      const { _id, __v, createdAt, updatedAt, ...previous } = before;
      await this.databaseService.repositories.checkoutModel.findByIdAndUpdate(checkoutId, previous);
      throw e;
    }
  }

  private snapshotCheckout(checkout: any): any {
    return checkout.toObject ? checkout.toObject() : structuredClone(checkout);
  }

  async applyCoupon(userId: string, body: any) {
    const { checkoutId, code } = body;
    if (!checkoutId) throw new BadRequestException('checkoutId is required');
    if (!code || !String(code).trim())
      throw new BadRequestException('Coupon code is required');

    const { checkoutModel, couponModel } = this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({
      _id: checkoutId,
      userId,
      isDelete: false,
    });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed')
      throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled')
      throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired')
      throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, {
        status: 'expired',
      });
      throw new BadRequestException('Checkout has expired');
    }

    const normalizedCode = String(code).trim().toUpperCase();
    const items = checkout.items as any[];
    const storeIdsInCheckout = [...new Set(items.map((i) => i.storeId))];

    // A platform (admin-issued) coupon has storeId: null and isn't tied to
    // any one seller — it must be matched by an explicit scope:'platform'
    // branch, since `{$in: storeIdsInCheckout}` (real ids only) can never
    // match a null storeId.
    const perStore = await Promise.all(storeIdsInCheckout.map((id) => visitorOverrides(String(id))));
    const coupon = await couponModel.findOne({
      code: normalizedCode,
      ...activeClause({ ...NO_OVERRIDES, discountsOn: perStore.flatMap((o) => o.discountsOn), discountsOff: perStore.flatMap((o) => o.discountsOff) }),
      isDelete: false,
      $or: [{ scope: 'platform' }, { storeId: { $in: storeIdsInCheckout } }],
    });
    if (!coupon) {
      // Not a seller/platform coupon — the buyer's single "promo code" input
      // also accepts a LoyaltyReward redemption voucher (LoyaltyService
      // .redeemReward), so try that before failing outright.
      return this.applyRewardVoucher(checkout, items, storeIdsInCheckout, normalizedCode, userId);
    }
    if (coupon.startsAt && coupon.startsAt > new Date())
      throw await this.couponFailed(coupon, 'This coupon is not active yet');
    if (coupon.expiresAt && coupon.expiresAt < new Date())
      throw await this.couponFailed(coupon, 'This coupon has expired');
    if (coupon.usageLimit != null && coupon.usageCount >= coupon.usageLimit) {
      throw await this.couponFailed(coupon, 'This coupon has reached its usage limit');
    }
    // Segment-restricted coupon: only CURRENT members of that saved segment may redeem it (evaluated now, not a snapshot).
    if ((coupon as any).customerSegmentId) {
      const member = this.customerSegments && coupon.storeId
        ? await this.customerSegments.isMember(String(coupon.storeId), String((coupon as any).customerSegmentId), userId).catch(() => false)
        : false;
      if (!member) throw await this.couponFailed(coupon, 'This coupon is not available for your account');
    }

    // "One use per customer": a buyer who already placed an order with this code cannot use it again.
    if ((coupon as any).oncePerCustomer && (await this.hasUsedCouponBefore(userId, coupon))) {
      throw await this.couponFailed(coupon, 'You have already used this coupon.');
    }

    // Which codes stay: the ones already on the checkout when they all combine with the new one, else only the new one.
    const applied = await this.loadAppliedCoupons(checkout);
    const others = applied.filter((c) => c.code !== coupon.code);
    const keep = canCombineCodes(others, coupon) ? others : [];
    const replaced = keep.length ? [] : others.map((c) => String(c.code));
    const result = await this.applyCouponSet(userId, checkout, items, [...keep, coupon], normalizedCode);
    return { ...result, data: { ...result.data, replaced } };
  }

  /** The discount-code documents currently on this checkout (none for a reward voucher). */
  private async loadAppliedCoupons(checkout: any): Promise<any[]> {
    const codes = appliedCodes(checkout);
    if (!codes.length || checkout.couponSourceType === 'reward_voucher') return [];
    const rows: any[] = [];
    for (const code of codes) {
      const row = await this.databaseService.repositories.couponModel.findOne(
        checkout.couponStoreId ? { storeId: checkout.couponStoreId, code, isDelete: false } : { code, scope: 'platform', isDelete: false },
      );
      if (row) rows.push(row);
    }
    return rows;
  }

  /** Recomputes the whole stack of codes from undiscounted prices. A code other than `mustApply` that no longer fits is dropped. */
  private async applyCouponSet(userId: string, checkout: any, items: any[], coupons: any[], mustApply: string | null) {
    const hadFreeShipping = !!checkout.couponFreeShipping;
    const before = hadFreeShipping || coupons.some((c) => c.discountType === 'free_shipping') ? this.snapshotCheckout(checkout) : null;

    // Revert any previously-applied codes first so re-applying (or
    // switching codes) always computes from a clean, undiscounted baseline.
    this.revertCouponFromItems(items);

    const run: CouponRun = { productLines: new Set<any>(), orderBasis: null };
    const done: { coupon: any; discount: number; currency: string; freeShipping: boolean }[] = [];
    for (const coupon of sortByClass(coupons)) {
      try {
        done.push({ coupon, ...(await this.computeCoupon(checkout, items, coupon, run)) });
      } catch (e) {
        if (coupon.code === mustApply) throw e;
      }
    }
    return this.saveAppliedCoupons(userId, checkout, items, done, before);
  }

  /** Works out one code against the cart's current prices and takes it off the lines. */
  private async computeCoupon(checkout: any, items: any[], coupon: any, run: CouponRun): Promise<{ discount: number; currency: string; freeShipping: boolean }> {
    const freeShipping = coupon.discountType === 'free_shipping';
    const isPlatformCoupon = coupon.scope === 'platform';
    // A seller coupon only ever discounts its own store's items (still in
    // that store's own native currency); a platform coupon spans every
    // store/currency in the checkout, so its basis is the checkout's own
    // display currency, computed via per-line conversion like every other
    // checkout-level total.
    // Gift card lines are never discounted and never count towards a code's minimum.
    const sellable = items.filter((i) => i.giftCardValue == null);
    const storeItems = isPlatformCoupon
      ? sellable
      : sellable.filter((i) => i.storeId === coupon.storeId);
    const couponStoreCurrency = isPlatformCoupon
      ? checkout.currency
      : storeItems[0]?.currency ?? checkout.currency;
    const storeSubtotal = isPlatformCoupon
      ? this.convertedSubtotal(storeItems, couponStoreCurrency, checkout.fxSnapshots as any)
      : this.round(storeItems.reduce((s, i) => s + i.totalPrice, 0));

    // A code for specific products / collections only ever looks at those lines (its minimum too, like Shopify).
    const targets = !isPlatformCoupon && !freeShipping ? await this.loadCouponTargets(coupon, storeItems) : null;
    const buyIds = targets ? targetedProductIds(coupon as any, targets.products, targets.collections) : null;
    const getIds = targets && coupon.discountType === 'bogo'
      ? targetedProductIds({ appliesTo: (coupon as any).getAppliesTo, productIds: (coupon as any).getProductIds, collectionIds: (coupon as any).getCollectionIds }, targets.products, targets.collections)
      : null;
    const isBuy = (i: any) => !buyIds || buyIds.has(String(i.productId));
    const isGet = (i: any) => !!getIds && getIds.has(String(i.productId));
    // A seller's amounts are in the store's own currency (older codes have none saved); a platform coupon's are USD.
    const amountCurrency: string = coupon.currency ?? (isPlatformCoupon ? 'USD' : couponStoreCurrency);
    const covered = storeItems.filter((i) => isBuy(i) || isGet(i));
    if (covered.length === 0) throw new BadRequestException("This code doesn't apply to the items in your cart.");
    if (freeShipping && !storeItems.some((i) => i.type === 'physical')) {
      throw new BadRequestException('This code is for free shipping and nothing in your cart needs shipping.');
    }
    const minimumBasis = buyIds && (coupon as any).appliesTo && (coupon as any).appliesTo !== 'order'
      ? this.round(covered.reduce((s, i) => s + i.totalPrice, 0))
      : storeSubtotal;

    if (coupon.minOrderAmount != null) {
      // minOrderAmount has no currency field of its own on the Coupon schema
      // — it's implicitly denominated the same as discountValue
      // (coupon.currency), same conversion treatment as the discount itself.
      const minOrderInStoreCurrency = this.exchangeRateService.convertWithSnapshots(
        coupon.minOrderAmount,
        amountCurrency,
        couponStoreCurrency,
        (checkout.fxSnapshots as any) ?? [],
      );
      if (minimumBasis < minOrderInStoreCurrency) {
        // Shopify: the buyer sees the minimum in their own (checkout) currency, converted at checkout.
        const shownCurrency = checkout.currency ?? couponStoreCurrency;
        const shown = shownCurrency === couponStoreCurrency
          ? minOrderInStoreCurrency
          : this.round(this.exchangeRateService.convertWithSnapshots(minOrderInStoreCurrency, couponStoreCurrency, shownCurrency, (checkout.fxSnapshots as any) ?? []));
        throw new BadRequestException(
          isPlatformCoupon
            ? `This coupon requires a minimum order of ${shown} ${shownCurrency}`
            : `This coupon requires a minimum order of ${shown} ${shownCurrency} from this store`,
        );
      }
    }

    // Items already discounted by an active platform campaign ("sale" items)
    // don't stack with a coupon code on top — standard "not combinable with
    // other offers" rule, and it also keeps a line from being discounted
    // twice down toward/below $0. minOrderAmount above still checks the
    // buyer's full spend at the store, but the coupon itself only ever comes
    // out of the non-sale portion.
    // Shopify "Combinations": the code and/or an automatic discount can say they are not to be used together; the default is
    // to combine, so a store that never touched the setting behaves exactly as before.
    // Free shipping discounts the delivery, never the lines.
    if (freeShipping) {
      const count = storeItems.reduce((s, i) => s + (Number(i.quantity) || 0), 0);
      if ((coupon as any).minQuantity != null && count < (coupon as any).minQuantity) {
        throw new BadRequestException(`This coupon requires at least ${(coupon as any).minQuantity} items in your cart.`);
      }
      return { discount: 0, currency: couponStoreCurrency, freeShipping: true };
    }

    const autoIdsOnItems = [...new Set(storeItems.filter((i) => i.autoDiscountUSD > 0 && i.autoDiscountId).map((i) => String(i.autoDiscountId)))];
    const blockedAutoIds = autoIdsOnItems.length ? await this.discountsService.idsNotCombinableWithCoupons(autoIdsOnItems) : new Set<string>();
    const { eligible: allowedItems, blockedByAutomatic } = selectCouponEligibleItems(covered, {
      couponCombinesWithAutomatic: (coupon as any).combinesWithAutomatic !== false,
      blockedAutoIds,
    });
    // A line gets only one product discount: codes applied earlier keep theirs.
    const isProductCode = couponClass(coupon) === 'product';
    const eligibleItems = isProductCode ? allowedItems.filter((i) => !run.productLines.has(i)) : allowedItems;
    if (allowedItems.length > 0 && eligibleItems.length === 0) {
      throw new BadRequestException('Another discount code already covers these items.');
    }
    if (eligibleItems.length === 0) {
      throw new BadRequestException(
        blockedByAutomatic
          ? "This code can't be combined with the automatic discount on these items."
          : "This coupon can't be combined with the active sale on these items.",
      );
    }
    // Minimum quantity of items (counted on the items the coupon can actually discount).
    if ((coupon as any).minQuantity != null) {
      const qty = eligibleItems.reduce((s, i) => s + (Number(i.quantity) || 0), 0);
      if (qty < (coupon as any).minQuantity) {
        throw new BadRequestException(`This coupon requires at least ${(coupon as any).minQuantity} item${(coupon as any).minQuantity === 1 ? '' : 's'} in your cart.`);
      }
    }
    const remaining = isPlatformCoupon
      ? this.convertedSubtotal(eligibleItems, couponStoreCurrency, checkout.fxSnapshots as any)
      : this.round(eligibleItems.reduce((s, i) => s + i.totalPrice, 0));
    // Order discounts are worked out on the subtotal after product discounts, not on each other's result.
    if (!isProductCode && !run.orderBasis) run.orderBasis = new Map(items.map((i) => [i, i.totalPrice as number]));
    const eligibleSubtotal = !isProductCode && !isPlatformCoupon
      ? this.round(eligibleItems.reduce((s, i) => s + (run.orderBasis!.get(i) ?? i.totalPrice), 0))
      : remaining;

    // `storeItems[].totalPrice` above is still in the SELLING STORE'S own
    // native currency (never converted — only the checkout-level subtotal
    // is), so a fixed-amount coupon's discountValue (denominated in
    // coupon.currency — that same store's currency for a seller coupon, or
    // 'USD' for a platform coupon, per Coupon.currency's schema comment)
    // must be converted into the STORE's currency here, not the buyer's
    // checkout currency, before being subtracted from a store-native total.
    const fixedValue = () => this.exchangeRateService.convertWithSnapshots(
      coupon.discountValue,
      amountCurrency,
      couponStoreCurrency,
      (checkout.fxSnapshots as any) ?? [],
    );
    // Buy X get Y and "fixed amount on products" work line by line; the others are one amount spread over the lines.
    let lineShares: number[] | null = null;
    if (coupon.discountType === 'bogo') {
      lineShares = buyXGetYDiscounts(eligibleItems, isBuy, isGet, {
        buyQuantity: (coupon as any).buyQuantity ?? 0,
        getQuantity: (coupon as any).getQuantity ?? 0,
        percent: (coupon as any).getDiscountPercent ?? 100,
        maxUsesPerOrder: (coupon as any).maxUsesPerOrder,
      }, (n) => this.round(n));
    } else if (coupon.discountType === 'fixed' && buyIds && (coupon as any).appliesTo && (coupon as any).appliesTo !== 'order') {
      lineShares = fixedProductDiscounts(eligibleItems, fixedValue(), (coupon as any).oncePerOrder === true, (n) => this.round(n));
    }
    const totalDiscount = lineShares
      ? this.round(lineShares.reduce((s, n) => s + n, 0))
      : coupon.discountType === 'percentage'
        ? Math.min(this.round(eligibleSubtotal * (coupon.discountValue / 100)), remaining)
        : Math.min(fixedValue(), remaining);
    if (coupon.discountType === 'bogo' && totalDiscount <= 0) {
      throw new BadRequestException(`Add ${(coupon as any).buyQuantity} item(s) to buy and ${(coupon as any).getQuantity} item(s) to get to use this code.`);
    }

    // A coupon that computes to zero real savings (e.g. every eligible item
    // is free, or a fixed-amount coupon on a $0 eligible subtotal) must be
    // rejected outright, the same way "no eligible items at all" already is
    // above — silently marking it "applied" for Rs0/$0 would look successful
    // to the buyer while doing nothing, which no real checkout does.
    if (totalDiscount <= 0) {
      throw new BadRequestException(
        eligibleItems.length < storeItems.length
          ? "This coupon doesn't apply any discount here — the eligible items in your cart are already on sale or have no remaining value to discount."
          : "This coupon doesn't apply any discount to your cart.",
      );
    }

    if (lineShares) {
      this.distributeCouponShares(eligibleItems, lineShares);
    } else if (isPlatformCoupon) {
      // A platform coupon's basis/discount is in the checkout's own display
      // currency, but each eligible item's totalPrice is still in that
      // item's OWN native seller currency — proportional weighting AND the
      // final per-item deduction both need a per-item currency conversion,
      // unlike the single-currency seller-coupon path above.
      this.distributePlatformCouponDiscount(
        eligibleItems,
        totalDiscount,
        couponStoreCurrency,
        checkout.fxSnapshots as any,
      );
    } else {
      this.distributeCouponDiscount(eligibleItems, totalDiscount);
    }

    if (isProductCode) eligibleItems.forEach((i, idx) => { if (!lineShares || lineShares[idx] > 0) run.productLines.add(i); });
    return { discount: totalDiscount, currency: couponStoreCurrency, freeShipping: false };
  }

  private async saveAppliedCoupons(userId: string, checkout: any, items: any[], done: { coupon: any; discount: number; currency: string; freeShipping: boolean }[], before: any) {
    const checkoutId = String(checkout._id);
    // Store credit is the outermost layer: re-applied on top of whatever the other discounts just produced.
    const sc = await this.settleStoreCredit(checkout, items);

    const newSubtotal = this.convertedSubtotal(items, checkout.currency, checkout.fxSnapshots as any);
    this.requoteItemTax(items, checkout);
    const newTotal = this.checkoutTotal(newSubtotal, checkout);

    const codes = done.map((d) => String(d.coupon.code));
    const label = codes.length ? codes.join(', ') : null;
    const totalDiscount = this.round(done.reduce((s, d) => s + d.discount, 0));
    const currency = done[0]?.currency ?? checkout.currency;
    const shippingCode = done.find((d) => d.freeShipping)?.coupon.code ?? null;

    await this.databaseService.repositories.checkoutModel.findByIdAndUpdate(checkoutId, {
      items: items.map((i: any) => (i.toObject ? i.toObject() : i)),
      subtotal: newSubtotal,
      storeCreditDiscountTotalUSD: sc.applied,
      totalAmount: newTotal,
      taxAmount: checkout.taxAmount,
      includedTaxAmount: checkout.includedTaxAmount ?? 0,
      couponCode: label,
      couponCodes: codes,
      couponStoreId: done[0]?.coupon.storeId ?? null,
      couponSourceType: 'coupon',
      couponDiscountTotalUSD: totalDiscount,
      couponFreeShipping: !!shippingCode,
      couponShippingCode: shippingCode,
    });
    const shipping = before ? await this.repriceShippingOrRestore(userId, checkoutId, before) : null;

    return {
      success: true,
      message: 'Coupon applied',
      data: {
        checkoutId,
        couponCode: label as string,
        couponCodes: codes,
        couponDiscountUSD: this.toCheckoutCurrency(totalDiscount, currency, checkout),
        freeShipping: !!shippingCode,
        subtotal: newSubtotal,
        shippingFee: shipping ? shipping.data.shippingFee : checkout.shippingFee || 0,
        taxAmount: shipping ? shipping.data.taxAmount : checkout.taxAmount,
        totalAmount: shipping ? shipping.data.totalAmount : newTotal,
        storeCreditDiscountUSD: this.toCheckoutCurrency(sc.applied, sc.currency ?? checkout.currency, checkout),
        ...this.splitSubtotalsByType(items),
      },
    };
  }

  async removeCoupon(userId: string, body: any) {
    const { checkoutId } = body;
    if (!checkoutId) throw new BadRequestException('checkoutId is required');

    const { checkoutModel } = this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({
      _id: checkoutId,
      userId,
      isDelete: false,
    });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed')
      throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled')
      throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired')
      throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, {
        status: 'expired',
      });
      throw new BadRequestException('Checkout has expired');
    }

    const items = checkout.items as any[];
    // Removing one of several codes re-works the rest; a gift card sits on top of them, so it still has to be re-applied.
    const only = body.code ? String(body.code).trim().toUpperCase() : null;
    if (only && !checkout.giftCardCode) {
      const left = (await this.loadAppliedCoupons(checkout)).filter((c) => c.code !== only);
      if (left.length) return this.applyCouponSet(userId, checkout, items, left, null);
    }
    const before = (checkout as any).couponFreeShipping ? this.snapshotCheckout(checkout) : null;
    this.revertCouponFromItems(items);
    // A gift card's "before" snapshot may have been captured on top of this
    // coupon's discount (if it was applied afterward) — reverting only the
    // coupon would leave that snapshot pointing at a price that no longer
    // exists once the coupon is gone. Reverting both and requiring a
    // re-apply of the gift card is the safe, always-correct behavior; a
    // silent partial-revert here would risk double-crediting or
    // under-crediting the buyer.
    const hadGiftCard = !!checkout.giftCardCode;
    this.revertGiftCardFromItems(items);

    // Store credit is the outermost layer: re-applied on top of whatever the other discounts just produced.

    const sc = await this.settleStoreCredit(checkout, items);

    const newSubtotal = this.convertedSubtotal(items, checkout.currency, checkout.fxSnapshots as any);
    this.requoteItemTax(items, checkout);
    const newTotal = this.checkoutTotal(newSubtotal, checkout);

    await checkoutModel.findByIdAndUpdate(checkoutId, {
      items: items.map((i: any) => (i.toObject ? i.toObject() : i)),
      subtotal: newSubtotal,
      storeCreditDiscountTotalUSD: sc.applied,
      totalAmount: newTotal,
      taxAmount: checkout.taxAmount,
      includedTaxAmount: checkout.includedTaxAmount ?? 0,
      couponCode: null,
      couponStoreId: null,
      couponSourceType: 'coupon',
      couponDiscountTotalUSD: 0, couponFreeShipping: false, couponCodes: [], couponShippingCode: null,
      ...(hadGiftCard ? { giftCards: [], giftCardCode: null, giftCardStoreId: null, giftCardDiscountTotalUSD: 0 } : {}),
    });
    const shipping = before ? await this.repriceShippingOrRestore(userId, checkoutId, before) : null;

    return {
      success: true,
      message: hadGiftCard ? 'Coupon removed — please re-apply your gift card' : 'Coupon removed',
      data: {
        checkoutId,
        subtotal: newSubtotal,
        shippingFee: shipping ? shipping.data.shippingFee : checkout.shippingFee || 0,
        taxAmount: shipping ? shipping.data.taxAmount : checkout.taxAmount,
        totalAmount: shipping ? shipping.data.totalAmount : newTotal,
        storeCreditDiscountUSD: this.toCheckoutCurrency(sc.applied, sc.currency ?? checkout.currency, checkout),
        ...this.splitSubtotalsByType(items),
      },
    };
  }

  /** Applies a GiftCard's remaining balance to its own store's items in this
   *  checkout — kept in a completely separate checkout slot from
   *  couponCode/couponStoreId (see Checkout.giftCardCode) so a buyer can
   *  stack a gift card with a coupon/reward voucher, unlike coupon vs.
   *  reward-voucher which share one slot. Applies across ALL of that
   *  store's items (no "not combinable with sale items" exclusion — a gift
   *  card spends the buyer's own money/credit, it isn't a promotional
   *  stacking concern the way a coupon code is). Only ever partially
   *  consumes the card's balance here — the actual deduction happens at
   *  order placement (see GiftCardsService.redeemAtOrderPlacement), so an
   *  abandoned checkout never burns real gift-card value. */
  async applyGiftCard(userId: string, body: any) {
    const { checkoutId, code } = body;
    if (!checkoutId) throw new BadRequestException('checkoutId is required');
    if (!code || !String(code).trim()) throw new BadRequestException('Gift card code is required');

    const { checkoutModel } = this.databaseService.repositories;
    const checkout = await checkoutModel.findOne({ _id: checkoutId, userId, isDelete: false });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed') throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled') throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired') throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'expired' });
      throw new BadRequestException('Checkout has expired');
    }

    const normalizedCode = String(code).trim().toUpperCase();
    const items = checkout.items as any[];
    const storeIdsInCheckout = [...new Set(items.map((i) => i.storeId))];

    let giftCard: any = null;
    for (const sId of storeIdsInCheckout) {
      giftCard = await this.giftCardsService.findRedeemable(sId, normalizedCode);
      if (giftCard) break;
    }
    if (!giftCard) {
      throw new BadRequestException('This gift card code is invalid, inactive, or not applicable to items in your cart');
    }

    const current = this.appliedGiftCards(checkout).map((c) => c.code);
    if (current.includes(normalizedCode)) throw new BadRequestException('This gift card is already applied.');
    if (current.length >= MAX_GIFT_CARDS) throw new BadRequestException(`You can use up to ${MAX_GIFT_CARDS} gift cards on one order.`);
    if (current.length && checkout.giftCardStoreId && checkout.giftCardStoreId !== giftCard.storeId) {
      throw new BadRequestException('Gift cards from different stores cannot be used on one order.');
    }

    const set = await this.setGiftCards(checkout, items, [...current, normalizedCode], giftCard.storeId);
    const mine = set.cards.find((c) => c.code === normalizedCode);
    if (!mine) throw new BadRequestException("There's nothing left to apply this gift card to.");

    return {
      success: true,
      message: 'Gift card applied',
      data: {
        checkoutId,
        giftCardCode: set.label,
        giftCardCodes: set.cards.map((c) => c.code),
        giftCardDiscountUSD: set.discount,
        // The added card's OWN remaining balance — its own currency, never converted (not combined with checkout totals).
        remainingBalance: this.round(giftCard.balance - mine.amount),
        remainingBalanceCurrency: giftCard.currency ?? null,
        subtotal: set.subtotal,
        shippingFee: checkout.shippingFee || 0,
        totalAmount: set.total,
        storeCreditDiscountUSD: set.storeCredit,
        ...this.splitSubtotalsByType(items),
      },
    };
  }

  /** The gift cards on a checkout (a checkout from before several cards only has the single code). */
  private appliedGiftCards(checkout: any): { code: string; amount: number }[] {
    if (checkout.giftCards?.length) return checkout.giftCards.map((c: any) => ({ code: c.code, amount: c.amount }));
    return checkout.giftCardCode ? [{ code: checkout.giftCardCode, amount: checkout.giftCardDiscountTotalUSD ?? 0 }] : [];
  }

  /**
   * Re-applies exactly these gift cards, in the order they were added, and saves the checkout. A card that is no longer
   * usable, or that has nothing left to pay, is dropped.
   */
  private async setGiftCards(checkout: any, items: any[], codes: string[], storeId: string) {
    this.revertGiftCardFromItems(items);
    const storeItems = items.filter((i) => i.storeId === storeId && i.giftCardValue == null);
    let left = this.round(storeItems.reduce((s, i) => s + i.totalPrice, 0));

    const cards: { code: string; amount: number }[] = [];
    for (const code of codes) {
      if (left <= 0) break;
      const card: any = await this.giftCardsService.findRedeemable(storeId, code);
      if (!card) continue;
      const amount = this.round(Math.min(card.balance, left));
      cards.push({ code, amount });
      left = this.round(left - amount);
    }
    const applied = this.round(cards.reduce((s, c) => s + c.amount, 0));
    if (applied > 0) this.distributeGiftCardDiscount(storeItems, applied);

    // Store credit is the outermost layer: re-applied on top of whatever the other discounts just produced.
    const sc = await this.settleStoreCredit(checkout, items);
    const subtotal = this.convertedSubtotal(items, checkout.currency, checkout.fxSnapshots as any);
    const total = this.checkoutTotal(subtotal, checkout);
    const label = cards.map((c) => c.code).join(', ') || null;

    await this.databaseService.repositories.checkoutModel.findByIdAndUpdate(checkout._id, {
      items: items.map((i: any) => (i.toObject ? i.toObject() : i)),
      subtotal,
      storeCreditDiscountTotalUSD: sc.applied,
      totalAmount: total,
      giftCards: cards,
      giftCardCode: label,
      giftCardStoreId: cards.length ? storeId : null,
      giftCardDiscountTotalUSD: applied,
    });

    return {
      cards, label, subtotal, total,
      discount: this.toCheckoutCurrency(applied, storeItems[0]?.currency ?? checkout.currency, checkout),
      storeCredit: this.toCheckoutCurrency(sc.applied, sc.currency ?? checkout.currency, checkout),
    };
  }

  async removeGiftCard(userId: string, body: any) {
    const { checkoutId } = body;
    if (!checkoutId) throw new BadRequestException('checkoutId is required');

    const { checkoutModel } = this.databaseService.repositories;
    const checkout = await checkoutModel.findOne({ _id: checkoutId, userId, isDelete: false });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed') throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled') throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired') throw new BadRequestException('Checkout has expired');

    const items = checkout.items as any[];
    // Removing one named card keeps the others (and the discount codes under them).
    const only = body.code ? String(body.code).trim().toUpperCase() : null;
    if (only) {
      const current = this.appliedGiftCards(checkout).map((c) => c.code);
      if (!current.includes(only)) throw new BadRequestException('That gift card is not applied.');
      const set = await this.setGiftCards(checkout, items, current.filter((c) => c !== only), checkout.giftCardStoreId!);
      return {
        success: true,
        message: 'Gift card removed',
        data: {
          checkoutId,
          giftCardCode: set.label,
          giftCardCodes: set.cards.map((c) => c.code),
          giftCardDiscountUSD: set.discount,
          couponCode: checkout.couponCode ?? null,
          couponCodes: checkout.couponCodes ?? [],
          couponDiscountUSD: this.toCheckoutCurrency(checkout.couponDiscountTotalUSD ?? 0, items.find((i) => i.storeId === checkout.couponStoreId)?.currency ?? checkout.currency, checkout),
          subtotal: set.subtotal,
          shippingFee: checkout.shippingFee || 0,
          taxAmount: checkout.taxAmount,
          totalAmount: set.total,
          storeCreditDiscountUSD: set.storeCredit,
          ...this.splitSubtotalsByType(items),
        },
      };
    }

    const before = (checkout as any).couponFreeShipping ? this.snapshotCheckout(checkout) : null;
    this.revertGiftCardFromItems(items);
    // Same safety reasoning as removeCoupon's symmetric revert — see there.
    const hadCoupon = !!checkout.couponCode;
    this.revertCouponFromItems(items);

    // Store credit is the outermost layer: re-applied on top of whatever the other discounts just produced.

    const sc = await this.settleStoreCredit(checkout, items);

    const newSubtotal = this.convertedSubtotal(items, checkout.currency, checkout.fxSnapshots as any);
    this.requoteItemTax(items, checkout);
    const newTotal = this.checkoutTotal(newSubtotal, checkout);

    await checkoutModel.findByIdAndUpdate(checkoutId, {
      items: items.map((i: any) => (i.toObject ? i.toObject() : i)),
      subtotal: newSubtotal,
      storeCreditDiscountTotalUSD: sc.applied,
      totalAmount: newTotal,
      taxAmount: checkout.taxAmount,
      includedTaxAmount: checkout.includedTaxAmount ?? 0,
      giftCards: [],
      giftCardCode: null,
      giftCardStoreId: null,
      giftCardDiscountTotalUSD: 0,
      ...(hadCoupon ? { couponCode: null, couponStoreId: null, couponSourceType: 'coupon', couponDiscountTotalUSD: 0, couponFreeShipping: false, couponCodes: [], couponShippingCode: null } : {}),
    });
    const shipping = before ? await this.repriceShippingOrRestore(userId, checkoutId, before) : null;

    return {
      success: true,
      message: hadCoupon ? 'Gift card removed — please re-apply your coupon' : 'Gift card removed',
      data: {
        checkoutId,
        subtotal: newSubtotal,
        shippingFee: shipping ? shipping.data.shippingFee : checkout.shippingFee || 0,
        taxAmount: shipping ? shipping.data.taxAmount : checkout.taxAmount,
        totalAmount: shipping ? shipping.data.totalAmount : newTotal,
        storeCreditDiscountUSD: this.toCheckoutCurrency(sc.applied, sc.currency ?? checkout.currency, checkout),
        ...this.splitSubtotalsByType(items),
      },
    };
  }

  // ═══════════════════════════════════════════════════════════════════
  // STORE CREDIT (Shopify-style) — a customer's per-store credit balance applied at checkout
  // ═══════════════════════════════════════════════════════════════════

  /** Restores each item's pre-store-credit price/totalPrice in place — a no-op for items without it. */
  private revertStoreCreditFromItems(items: any[]) {
    for (const item of items) {
      if (item.totalPriceBeforeStoreCredit != null) {
        item.price = item.priceBeforeStoreCredit;
        item.totalPrice = item.totalPriceBeforeStoreCredit;
        item.priceBeforeStoreCredit = null;
        item.totalPriceBeforeStoreCredit = null;
        item.storeCreditDiscountUSD = 0;
      }
    }
  }

  private distributeStoreCreditDiscount(storeItems: any[], totalDiscount: number) {
    this.proportionallyDistribute(storeItems, totalDiscount, (item, share) => {
      item.priceBeforeStoreCredit = item.price;
      item.totalPriceBeforeStoreCredit = item.totalPrice;
      item.storeCreditDiscountUSD = share;
      item.totalPrice = this.round(item.totalPrice - share);
      item.price = item.quantity > 0 ? this.round(item.totalPrice / item.quantity) : item.totalPrice;
    });
  }

  /**
   * Brings the store-credit layer up to date: peels any previously-applied credit off the items,
   * and — if the buyer has it switched on — re-applies it, up to their CURRENT spendable balance
   * and the store's remaining item total. Called after every coupon / gift-card / voucher change so
   * the credit always sits on top of the final discounted prices. Returns the amount now applied
   * and the native currency it's denominated in (that store's — the persisted
   * `storeCreditDiscountTotalUSD` field must stay in this currency, see
   * StoreCreditService.assertCovers; callers convert only for display, via `toCheckoutCurrency`).
   */
  private async settleStoreCredit(checkout: any, items: any[]): Promise<{ applied: number; currency: string | null }> {
    this.revertStoreCreditFromItems(items);
    if (!checkout.storeCreditApplied || !checkout.storeCreditStoreId) return { applied: 0, currency: null };

    const storeItems = items.filter((i) => i.storeId === checkout.storeCreditStoreId && i.giftCardValue == null);
    const storeCurrency = storeItems[0]?.currency ?? checkout.currency;
    const storeSubtotal = this.round(storeItems.reduce((sum, i) => sum + i.totalPrice, 0));
    if (storeSubtotal <= 0) return { applied: 0, currency: storeCurrency };

    const balance = await this.storeCreditService.getSpendableBalance(checkout.storeCreditStoreId, String(checkout.userId));
    const amount = this.round(Math.min(balance, storeSubtotal));
    if (amount <= 0) return { applied: 0, currency: storeCurrency };

    this.distributeStoreCreditDiscount(storeItems, amount);
    return { applied: amount, currency: storeCurrency };
  }

  private async loadOpenCheckoutForCredit(userId: string, checkoutId: string) {
    if (!checkoutId) throw new BadRequestException('checkoutId is required');
    const { checkoutModel } = this.databaseService.repositories;
    const checkout = await checkoutModel.findOne({ _id: checkoutId, userId, isDelete: false });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed') throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled') throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired') throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'expired' });
      throw new BadRequestException('Checkout has expired');
    }
    return { checkout, checkoutModel };
  }

  /** Answers to the seller's extra checkout questions (CNIC, delivery time...), saved on the open checkout. */
  async setCustomFields(userId: string, body: any) {
    const { checkout, checkoutModel } = await this.loadOpenCheckoutForCredit(userId, body?.checkoutId);
    const storeId = (checkout as any).items?.[0]?.storeId;
    const store: any = storeId ? await this.databaseService.repositories.storeModel.findById(storeId).select('checkoutFields').lean() : null;
    const values = cleanValues(store?.checkoutFields ?? [], body?.values, false);
    await checkoutModel.updateOne({ _id: checkout._id }, { $set: { customFields: values } });
    return { success: true, message: 'Saved', data: { customFields: values } };
  }

  /** Shopify cart note: the buyer's message to the seller, kept on the open checkout and copied onto the order. */
  async setCustomerNote(userId: string, body: any) {
    const { checkout, checkoutModel } = await this.loadOpenCheckoutForCredit(userId, body?.checkoutId);
    if (body?.note != null && typeof body.note !== 'string') throw new BadRequestException('note must be text');
    const note = String(body?.note ?? '').trim().slice(0, 500);
    await checkoutModel.updateOne({ _id: checkout._id }, { $set: { customerNote: note } });
    return { success: true, message: 'Note saved', data: { customerNote: note } };
  }

  /** Whether the store sends order messages on WhatsApp at all, and what this buyer chose. */
  async getWhatsAppUpdates(userId: string, checkoutId: string) {
    const { checkout } = await this.loadOpenCheckoutForCredit(userId, checkoutId);
    const available = await this.storeSendsWhatsAppOrderUpdates((checkout as any).items?.[0]?.storeId);
    return { success: true, message: 'OK', data: { available, enabled: (checkout as any).whatsappUpdates === true } };
  }

  async setWhatsAppUpdates(userId: string, body: any) {
    const { checkout, checkoutModel } = await this.loadOpenCheckoutForCredit(userId, body?.checkoutId);
    const enabled = body?.enabled === true && (await this.storeSendsWhatsAppOrderUpdates((checkout as any).items?.[0]?.storeId));
    await checkoutModel.updateOne({ _id: checkout._id }, { $set: { whatsappUpdates: enabled } });
    return { success: true, message: 'Saved', data: { available: true, enabled } };
  }

  private async storeSendsWhatsAppOrderUpdates(storeId?: string): Promise<boolean> {
    if (!storeId) return false;
    const integration: any = await this.databaseService.repositories.storeIntegrationModel.findOne({
      storeId: String(storeId), type: 'whatsapp', provider: 'whatsapp_cloud', status: 'connected',
    });
    if (!integration?.config?.phoneNumberId) return false;
    return WHATSAPP_ORDER_EVENTS.some((e) => resolveWhatsAppEventSettings(integration.config, e).enabled);
  }

  /** Shopify billing address: `null` puts it back to "same as shipping". Copied onto the order. */
  async setBillingAddress(userId: string, body: any) {
    const { checkout, checkoutModel } = await this.loadOpenCheckoutForCredit(userId, body?.checkoutId);
    const billingAddress = cleanBillingAddress(body?.billingAddress);
    await checkoutModel.updateOne({ _id: checkout._id }, { $set: { billingAddress } });
    return { success: true, message: 'Billing address saved', data: { billingAddress } };
  }

  /** Shopify tipping: `{ percent }` for one of the store's options, `{ amount }` for the buyer's own, `{ amount: 0 }` to remove. */
  async setTip(userId: string, body: any) {
    const { checkout, checkoutModel } = await this.loadOpenCheckoutForCredit(userId, body?.checkoutId);
    const storeIds = [...new Set((checkout.items as any[]).map((i) => String(i.storeId)))];
    if (storeIds.length !== 1) throw new BadRequestException('Tips are only available when buying from one store.');
    const store: any = await this.databaseService.repositories.storeModel.findById(storeIds[0]).select('tipping').lean();
    const tip = computeTip(checkout.subtotal ?? 0, { percent: body?.percent, amount: body?.amount });
    if (tip.tipAmount > 0 && !store?.tipping?.enabled) throw new BadRequestException('This store does not take tips.');
    const totalAmount = this.checkoutTotal(checkout.subtotal, { shippingFee: checkout.shippingFee, taxAmount: checkout.taxAmount, tipAmount: tip.tipAmount });
    await checkoutModel.updateOne({ _id: checkout._id }, { $set: { ...tip, totalAmount } });
    return { success: true, message: 'Tip updated', data: { ...tip, totalAmount } };
  }

  /** Wholesale buyers: the purchase-order number printed on their order and invoice. Only for a checkout that carries a company snapshot. */
  async setB2BPoNumber(userId: string, body: any) {
    const { checkout, checkoutModel } = await this.loadOpenCheckoutForCredit(userId, body?.checkoutId);
    if (!(checkout as any).b2b?.companyId) throw new BadRequestException('Purchase order numbers are only for wholesale accounts.');
    if (body?.poNumber != null && typeof body.poNumber !== 'string') throw new BadRequestException('poNumber must be text');
    const poNumber = String(body?.poNumber ?? '').trim().slice(0, 60) || null;
    await checkoutModel.updateOne({ _id: checkout._id }, { $set: { 'b2b.poNumber': poNumber } });
    return { success: true, message: 'Purchase order number saved', data: { poNumber } };
  }

  private async persistStoreCredit(checkoutModel: any, checkout: any, items: any[], flag: { storeCreditApplied: boolean; storeCreditStoreId: string | null }) {
    const { applied, currency } = await this.settleStoreCredit({ ...checkout.toObject?.() ?? checkout, userId: checkout.userId, ...flag }, items);
    const newSubtotal = this.convertedSubtotal(items, checkout.currency, checkout.fxSnapshots as any);
    const newTotal = this.checkoutTotal(newSubtotal, checkout);
    await checkoutModel.findByIdAndUpdate(checkout._id, {
      items: items.map((i: any) => (i.toObject ? i.toObject() : i)),
      subtotal: newSubtotal,
      totalAmount: newTotal,
      storeCreditApplied: flag.storeCreditApplied,
      storeCreditStoreId: flag.storeCreditApplied ? flag.storeCreditStoreId : null,
      storeCreditDiscountTotalUSD: applied,
    });
    return {
      success: true,
      data: {
        checkoutId: String(checkout._id),
        storeCreditApplied: flag.storeCreditApplied && applied > 0,
        storeCreditDiscountUSD: this.toCheckoutCurrency(applied, currency ?? checkout.currency, checkout),
        subtotal: newSubtotal,
        shippingFee: checkout.shippingFee || 0,
        totalAmount: newTotal,
        ...this.splitSubtotalsByType(items),
      },
    };
  }

  /** Switches the buyer's store credit on for this checkout (Shopify applies it automatically as a payment). */
  async applyStoreCredit(userId: string, body: any) {
    const { checkout, checkoutModel } = await this.loadOpenCheckoutForCredit(userId, body?.checkoutId);
    const items = checkout.items as any[];
    const storeIds = [...new Set(items.map((i) => i.storeId))];
    if (storeIds.length !== 1) {
      throw new BadRequestException('Store credit can only be used when checking out from a single store.');
    }
    const storeId = String(storeIds[0]);
    const balance = await this.storeCreditService.getSpendableBalance(storeId, String(userId));
    if (!(balance > 0)) throw new BadRequestException("You don't have any store credit at this store.");

    const res = await this.persistStoreCredit(checkoutModel, checkout, items, { storeCreditApplied: true, storeCreditStoreId: storeId });
    if (!(res.data.storeCreditDiscountUSD > 0)) throw new BadRequestException('There is nothing left in your cart to apply store credit to.');
    return { ...res, message: 'Store credit applied' };
  }

  async removeStoreCredit(userId: string, body: any) {
    const { checkout, checkoutModel } = await this.loadOpenCheckoutForCredit(userId, body?.checkoutId);
    const res = await this.persistStoreCredit(checkoutModel, checkout, checkout.items as any[], { storeCreditApplied: false, storeCreditStoreId: null });
    return { ...res, message: 'Store credit removed' };
  }

  /** Restores each item's pre-gift-card price/totalPrice in place — a no-op
   *  for items that never had a gift card applied. Mirrors
   *  revertCouponFromItems below. */
  private revertGiftCardFromItems(items: any[]) {
    this.revertStoreCreditFromItems(items); // store credit sits on top of a gift card — peel it first
    for (const item of items) {
      if (item.totalPriceBeforeGiftCard != null) {
        item.price = item.priceBeforeGiftCard;
        item.totalPrice = item.totalPriceBeforeGiftCard;
        item.priceBeforeGiftCard = null;
        item.totalPriceBeforeGiftCard = null;
        item.giftCardDiscountUSD = 0;
      }
    }
  }

  /** Same distribution math as distributeCouponDiscount, writing to the
   *  gift-card-specific item fields instead so the two discounts never
   *  clobber each other's "before" bookkeeping when both are applied. */
  private distributeGiftCardDiscount(storeItems: any[], totalDiscount: number) {
    this.proportionallyDistribute(storeItems, totalDiscount, (item, share) => {
      item.priceBeforeGiftCard = item.price;
      item.totalPriceBeforeGiftCard = item.totalPrice;
      item.giftCardDiscountUSD = share;
      item.totalPrice = this.round(item.totalPrice - share);
      item.price = item.quantity > 0 ? this.round(item.totalPrice / item.quantity) : item.totalPrice;
    });
  }

  /** Fallback path for applyCoupon when the typed code isn't a Coupon —
   *  checks whether it's an active RewardVoucher issued to this buyer by
   *  LoyaltyService.redeemReward instead. Always store-scoped (loyalty
   *  programs are per-store) and shares the same couponCode/couponStoreId
   *  checkout slot as a real coupon (see Checkout.couponSourceType) — only
   *  one of the two can be applied at a time, same as switching coupon codes. */
  private async applyRewardVoucher(
    checkout: any,
    items: any[],
    storeIdsInCheckout: string[],
    normalizedCode: string,
    userId: string,
  ) {
    const { checkoutModel, rewardVoucherModel } = this.databaseService.repositories;

    const voucher = await rewardVoucherModel.findOne({
      code: normalizedCode,
      userId,
      status: 'active',
      isDelete: false,
      storeId: { $in: storeIdsInCheckout },
    });
    if (!voucher)
      throw new BadRequestException(
        'This coupon code is invalid or not applicable to items in your cart',
      );
    if (voucher.expiresAt < new Date()) {
      await rewardVoucherModel.updateOne({ _id: voucher._id }, { status: 'expired' });
      throw new BadRequestException('This reward code has expired');
    }

    const before = (checkout as any).couponFreeShipping ? this.snapshotCheckout(checkout) : null;
    this.revertCouponFromItems(items);
    const storeItems = items.filter((i) => i.storeId === voucher.storeId && i.giftCardValue == null);

    if (voucher.type === 'free_shipping') {
      // Re-priced below when a delivery option was already chosen; otherwise applied when it is.
      const chosen = before ?? this.snapshotCheckout(checkout);
      const sc = await this.settleStoreCredit(checkout, items);
      const newSubtotal = this.convertedSubtotal(items, checkout.currency, checkout.fxSnapshots as any);
      this.requoteItemTax(items, checkout);
      const newTotal = this.checkoutTotal(newSubtotal, checkout);
      await checkoutModel.findByIdAndUpdate(checkout._id, {
        items: items.map((i: any) => (i.toObject ? i.toObject() : i)),
        subtotal: newSubtotal,
        storeCreditDiscountTotalUSD: sc.applied,
        totalAmount: newTotal,
        taxAmount: checkout.taxAmount,
        includedTaxAmount: checkout.includedTaxAmount ?? 0,
        couponCode: normalizedCode,
        couponStoreId: voucher.storeId,
        couponSourceType: 'reward_voucher',
        couponFreeShipping: true,
        couponCodes: [],
        couponShippingCode: null,
        couponDiscountTotalUSD: 0,
      });
      const shipping = await this.repriceShippingOrRestore(userId, String(checkout._id), chosen);
      return {
        success: true,
        message: 'Reward applied',
        data: {
          checkoutId: checkout._id,
          couponCode: normalizedCode,
          couponDiscountUSD: 0,
          freeShipping: true,
          subtotal: newSubtotal,
          shippingFee: shipping ? shipping.data.shippingFee : checkout.shippingFee || 0,
          taxAmount: shipping ? shipping.data.taxAmount : checkout.taxAmount,
          totalAmount: shipping ? shipping.data.totalAmount : newTotal,
          storeCreditDiscountUSD: this.toCheckoutCurrency(sc.applied, sc.currency ?? checkout.currency, checkout),
          ...this.splitSubtotalsByType(items),
        },
      };
    }

    if (voucher.type === 'fixed_discount' || voucher.type === 'percentage_discount') {
      const eligibleItems = storeItems.filter((i) => !(i.campaignDiscountUSD > 0));
      if (eligibleItems.length === 0) {
        throw new BadRequestException(
          "This reward can't be combined with the active sale on these items.",
        );
      }
      const eligibleSubtotal = this.round(eligibleItems.reduce((s, i) => s + i.totalPrice, 0));
      const totalDiscount = voucher.type === 'percentage_discount'
        ? this.round(eligibleSubtotal * Math.min(100, voucher.discountValue ?? 0) / 100)
        : Math.min(voucher.discountValue ?? 0, eligibleSubtotal);
      if (totalDiscount <= 0) {
        throw new BadRequestException("This reward doesn't apply any discount to your cart.");
      }
      // discountValue is captured (at redemption time) in the issuing
      // store's own baseCurrency, and eligibleItems' totalPrice is that same
      // store's native currency — no FX conversion needed, unlike a
      // platform-scope Coupon.
      this.distributeCouponDiscount(eligibleItems, totalDiscount);

      // Store credit is the outermost layer: re-applied on top of whatever the other discounts just produced.

      const sc = await this.settleStoreCredit(checkout, items);

      const newSubtotal = this.convertedSubtotal(items, checkout.currency, checkout.fxSnapshots as any);
      this.requoteItemTax(items, checkout);
      const newTotal = this.checkoutTotal(newSubtotal, checkout);

      await checkoutModel.findByIdAndUpdate(checkout._id, {
        items: items.map((i: any) => (i.toObject ? i.toObject() : i)),
        subtotal: newSubtotal,
        storeCreditDiscountTotalUSD: sc.applied,
        totalAmount: newTotal,
        taxAmount: checkout.taxAmount,
        includedTaxAmount: checkout.includedTaxAmount ?? 0,
        couponCode: normalizedCode,
        couponStoreId: voucher.storeId,
        couponSourceType: 'reward_voucher',
        couponFreeShipping: false,
        couponCodes: [],
        couponShippingCode: null,
        couponDiscountTotalUSD: totalDiscount,
      });

      const shipping = before ? await this.repriceShippingOrRestore(userId, String(checkout._id), before) : null;

      return {
        success: true,
        message: 'Reward applied',
        data: {
          checkoutId: checkout._id,
          couponCode: normalizedCode,
          couponDiscountUSD: this.toCheckoutCurrency(totalDiscount, storeItems[0]?.currency ?? checkout.currency, checkout),
          subtotal: newSubtotal,
          shippingFee: shipping ? shipping.data.shippingFee : checkout.shippingFee || 0,
          taxAmount: shipping ? shipping.data.taxAmount : checkout.taxAmount,
          totalAmount: shipping ? shipping.data.totalAmount : newTotal,
          storeCreditDiscountUSD: this.toCheckoutCurrency(sc.applied, sc.currency ?? checkout.currency, checkout),
          ...this.splitSubtotalsByType(items),
        },
      };
    }

    // free_product — the buyer must already have that exact product in
    // their cart at this store; this voucher then zeroes out exactly one
    // unit of it. Auto-adding an unrelated product to the cart would need
    // full variant/price/stock resolution this flow doesn't otherwise do —
    // a disclosed, deliberate scope boundary.
    const targetItem = storeItems.find((i) => i.productId === voucher.productId);
    if (!targetItem) {
      throw new BadRequestException(
        'Add the free reward product to your cart first, then apply this code.',
      );
    }
    const unitPrice = targetItem.quantity > 0 ? targetItem.totalPrice / targetItem.quantity : targetItem.totalPrice;
    const freeAmount = this.round(Math.min(unitPrice, targetItem.totalPrice));
    targetItem.priceBeforeCoupon = targetItem.price;
    targetItem.totalPriceBeforeCoupon = targetItem.totalPrice;
    targetItem.couponDiscountUSD = freeAmount;
    targetItem.totalPrice = this.round(targetItem.totalPrice - freeAmount);
    targetItem.price = targetItem.quantity > 0 ? this.round(targetItem.totalPrice / targetItem.quantity) : targetItem.totalPrice;

    // Store credit is the outermost layer: re-applied on top of whatever the other discounts just produced.

    const sc = await this.settleStoreCredit(checkout, items);

    const newSubtotal = this.convertedSubtotal(items, checkout.currency, checkout.fxSnapshots as any);
    this.requoteItemTax(items, checkout);
    const newTotal = this.checkoutTotal(newSubtotal, checkout);

    await checkoutModel.findByIdAndUpdate(checkout._id, {
      items: items.map((i: any) => (i.toObject ? i.toObject() : i)),
      subtotal: newSubtotal,
      storeCreditDiscountTotalUSD: sc.applied,
      totalAmount: newTotal,
      taxAmount: checkout.taxAmount,
      includedTaxAmount: checkout.includedTaxAmount ?? 0,
      couponCode: normalizedCode,
      couponStoreId: voucher.storeId,
      couponSourceType: 'reward_voucher',
        couponFreeShipping: false,
        couponCodes: [],
        couponShippingCode: null,
      couponDiscountTotalUSD: freeAmount,
    });

      const shipping = before ? await this.repriceShippingOrRestore(userId, String(checkout._id), before) : null;

    return {
      success: true,
      message: 'Reward applied — one free item added',
      data: {
        checkoutId: checkout._id,
        couponCode: normalizedCode,
        couponDiscountUSD: this.toCheckoutCurrency(freeAmount, targetItem.currency ?? checkout.currency, checkout),
        subtotal: newSubtotal,
        shippingFee: shipping ? shipping.data.shippingFee : checkout.shippingFee || 0,
        taxAmount: shipping ? shipping.data.taxAmount : checkout.taxAmount,
        totalAmount: shipping ? shipping.data.totalAmount : newTotal,
        storeCreditDiscountUSD: this.toCheckoutCurrency(sc.applied, sc.currency ?? checkout.currency, checkout),
        ...this.splitSubtotalsByType(items),
      },
    };
  }

  /** Restores each item's pre-coupon price/totalPrice in place (mutates the
   *  passed array) — a no-op for items that never had a coupon applied. */
  private revertCouponFromItems(items: any[]) {
    this.revertStoreCreditFromItems(items); // store credit sits on top of a coupon — peel it first
    for (const item of items) {
      if (item.totalPriceBeforeCoupon != null) {
        item.price = item.priceBeforeCoupon;
        item.totalPrice = item.totalPriceBeforeCoupon;
        item.priceBeforeCoupon = null;
        item.totalPriceBeforeCoupon = null;
        item.couponDiscountUSD = 0;
      }
    }
  }

  /** Splits [totalDiscount] proportionally across [items] by each item's
   *  share of their combined totalPrice, invoking [applyToItem] once per item
   *  with its allocated share. The last item absorbs the rounding remainder
   *  so per-item shares always sum to `totalDiscount` exactly. Shared math
   *  behind both coupon and campaign discount application — only the fields
   *  each writes differ, not the allocation itself. */
  private proportionallyDistribute(
    items: any[],
    totalDiscount: number,
    applyToItem: (item: any, share: number) => void,
  ) {
    if (totalDiscount <= 0 || items.length === 0) return;
    const combinedSubtotal = items.reduce((s, i) => s + i.totalPrice, 0);
    if (combinedSubtotal <= 0) return;

    let allocated = 0;
    items.forEach((item, idx) => {
      const isLast = idx === items.length - 1;
      const share = isLast
        ? this.round(totalDiscount - allocated)
        : this.round(totalDiscount * (item.totalPrice / combinedSubtotal));
      allocated = this.round(allocated + share);
      applyToItem(item, share);
    });
  }

  /** Distributes a coupon's discount across the items it applies to, mutating
   *  price/totalPrice in place and keeping the pre-coupon baseline so
   *  removing/replacing a coupon can cleanly revert without compounding. */
  /** Writes an exact amount per line (Buy X get Y, fixed amount per item) with the same revert bookkeeping. */
  private distributeCouponShares(lines: any[], shares: number[]) {
    lines.forEach((item, idx) => {
      const share = shares[idx];
      if (!(share > 0)) return;
      this.takeOffLine(item, share);
    });
  }

  private takeOffLine(item: any, share: number) {
    if (item.totalPriceBeforeCoupon == null) {
      item.priceBeforeCoupon = item.price;
      item.totalPriceBeforeCoupon = item.totalPrice;
      item.couponDiscountUSD = 0;
    }
    item.couponDiscountUSD = this.round((item.couponDiscountUSD ?? 0) + share);
    item.totalPrice = this.round(item.totalPrice - share);
    item.price = item.quantity > 0 ? this.round(item.totalPrice / item.quantity) : item.totalPrice;
  }

  private distributeCouponDiscount(storeItems: any[], totalDiscount: number) {
    this.proportionallyDistribute(storeItems, totalDiscount, (item, share) => this.takeOffLine(item, share));
  }

  /** Same as `distributeCouponDiscount`, but for a platform-wide coupon
   *  whose eligible items can span multiple sellers/native currencies.
   *  [totalDiscount] is denominated in [basisCurrency] (the checkout's own
   *  display currency) — each item's proportional weight AND its final
   *  deducted share are computed by converting through [basisCurrency] and
   *  back into that item's own native currency, so a PKR line and a USD
   *  line in the same eligible set are never summed/subtracted as raw
   *  numbers of two different units. */
  private distributePlatformCouponDiscount(
    items: any[],
    totalDiscount: number,
    basisCurrency: string,
    fxSnapshots: FxSnapshot[],
  ) {
    if (totalDiscount <= 0 || items.length === 0) return;
    const weights = items.map((item) =>
      this.exchangeRateService.convertWithSnapshots(
        item.totalPrice,
        item.currency ?? basisCurrency,
        basisCurrency,
        fxSnapshots ?? [],
      ),
    );
    const combinedSubtotal = weights.reduce((s, w) => s + w, 0);
    if (combinedSubtotal <= 0) return;

    let allocatedInBasisCurrency = 0;
    items.forEach((item, idx) => {
      const isLast = idx === items.length - 1;
      const shareInBasisCurrency = isLast
        ? this.round(totalDiscount - allocatedInBasisCurrency)
        : this.round(totalDiscount * (weights[idx] / combinedSubtotal));
      allocatedInBasisCurrency = this.round(allocatedInBasisCurrency + shareInBasisCurrency);

      const shareInItemCurrency = this.exchangeRateService.convertWithSnapshots(
        shareInBasisCurrency,
        basisCurrency,
        item.currency ?? basisCurrency,
        fxSnapshots ?? [],
      );
      item.priceBeforeCoupon = item.price;
      item.totalPriceBeforeCoupon = item.totalPrice;
      item.couponDiscountUSD = shareInItemCurrency;
      item.totalPrice = this.round(item.totalPrice - shareInItemCurrency);
      item.price =
        item.quantity > 0
          ? this.round(item.totalPrice / item.quantity)
          : item.totalPrice;
    });
  }

  /** Distributes a seller's own AutomaticDiscount (DiscountsService) across
   *  the subset of items it targets — same math as a coupon's distribution,
   *  writing to the discount-specific fields instead. */
  /** Store rules that hide / rename / reorder payment methods (single-store checkouts only). */
  private async applyPaymentRules(checkout: any, userId: string, storeIds: string[], methods: string[]): Promise<string[]> {
    if (!this.checkoutRules || storeIds.length !== 1) return methods;
    try {
      const r = await this.checkoutRules.evaluateCheckoutStore(checkout, userId, storeIds[0]);
      return r ? filterRulePaymentMethods(methods, r.ev).methods : methods;
    } catch { return methods; }
  }

  /** Store rules that hide / rename / reorder delivery options for this buyer's cart. */
  private async applyShippingRulesToZones(storeId: string, userId: string | null | undefined, zones: any[]): Promise<any[]> {
    if (!this.checkoutRules || !userId || zones.length === 0) return zones;
    try {
      const ev = await this.checkoutRules.evaluateUserCart(storeId, userId);
      return ev ? applyRuleShipping(zones, ev).zones : zones;
    } catch { return zones; }
  }

  private distributeAutoDiscount(items: any[], totalDiscount: number, discountId: string) {
    this.proportionallyDistribute(items, totalDiscount, (item, share) => {
      if (item.originalPrice == null) item.originalPrice = item.price;
      item.autoDiscountId = discountId;
      item.autoDiscountUSD = share;
      item.totalPrice = this.round(item.totalPrice - share);
      item.price =
        item.quantity > 0
          ? this.round(item.totalPrice / item.quantity)
          : item.totalPrice;
    });
  }
}
