/* eslint-disable prettier/prettier */
import type { PlatformPlan } from './schemas/platform-plan.schema';

/**
 * THE source of truth for what each Solvexo platform plan INCLUDES.
 *
 * Solvexo's plans are fixed in code (like Shopify's Basic / Grow / Advanced / Plus):
 * what a plan contains — its limits and feature switches — is defined here, reviewed,
 * tested and deployed. The admin panel only manages how a plan is SOLD (price, intro
 * offer, badge, visibility, text) and edits the limit values inside guard-rails
 * (see `validatePlanLimits` / `validateTierOrder`). Admins can't create, delete or
 * archive these four plans, and can't change what kind of plan one is.
 *
 * Every limit below is one the backend REALLY enforces (EntitlementsService + the
 * feature guards it feeds) — a switch that nothing checks must never be sold.
 * Deliberately `false`/`null` in every plan, because the product has nothing behind
 * them yet: `advancedAnalyticsAllowed`, `marketplaceFeaturedBadge` (there is no central
 * marketplace any more), `slaUptimePercent`. Turn one on only once the feature behind it exists.
 * Store banners and paid promotions are dead (banners live in the theme's hero blocks, there is
 * no marketplace to advertise on): their limits are unlimited everywhere and never sold.
 *
 * `transactionFeeRate` is the Shopify-style THIRD-PARTY gateway fee: charged only on sales paid through
 * a gateway other than Solvexo Payments (SafePay, JazzCash…). Card sales through Solvexo Payments and
 * manual payments (COD, bank transfer) carry no commission — see commission-rules/payment-rail.ts.
 *
 * Everything else Solvexo ships (orders, draft orders, returns, gift cards, discount
 * codes, blog/pages/menus, themes & editor, inventory/purchase orders/stock counts,
 * Shippo shipping, newsletters, reviews, messaging, affiliate, tracking pixels,
 * metafields, integrations, mobile-app request…) has no plan gate, so it is part of
 * EVERY plan and is shown as such rather than as a per-plan row.
 */
export type PlanLimits = PlatformPlan['limits'];
export type PlanKey = 'basic' | 'grow' | 'advanced' | 'enterprise';

/** Bump when the limits/features in `PLAN_CATALOG` change — existing plan documents
 *  are re-aligned to the catalog once per bump (see PlatformPlanCatalogService). */
export const CATALOG_VERSION = 9; // v2: Enterprise became fixed-price · v3: transactionFeeRate now means the Shopify-style third-party gateway fee · v4: one uniform yearly discount (25%), yearly prices re-aligned once · v5: final plan matrix (banners/promotions dead and unlimited, abandoned cart + redirects + B2B on every plan, memberships/licenses/courses Grow+, API & webhooks Advanced+, B2B catalogs and monthly email limits). v6: no plan sells AI credits or AI SEO suggestions, and white-label branding is not a plan feature (every seller can switch the "Powered by" credit off). v7: wholesale (B2B) starts at Grow, not Basic. v8: point of sale (POS) is part of the plan (Grow and up), not a separate purchase; Basic has none. v9: A/B experiments (Rollouts) start at Grow; launches and events are on every plan. Re-alignment never touches prices.

/** Shopify bills a year up front at 25% off the monthly rate on every plan ($25→$19, $65→$49, $399→$299 a month).
 *  Solvexo applies the same discount to every plan so the catalog is internally consistent. */
export const YEARLY_DISCOUNT = 0.25;
export const yearlyPriceFor = (monthlyPriceUSD: number): number => Math.round(monthlyPriceUSD * 12 * (1 - YEARLY_DISCOUNT));

/** Plans aligned before this catalog version get their yearly price replaced once (earlier values were
 *  inconsistent, e.g. Grow billed $66/mo yearly vs $49 monthly); after that the admin owns the yearly price. */
export const YEARLY_ALIGN_FROM_VERSION = 4;

/** Launch offer: every self-serve core plan's price is cut by this share ONCE (see
 *  PlatformPlanCatalogService.applyLaunchDiscount). The old price becomes the crossed-out
 *  "was" price; what Stripe charges is the new, lower price. Admins can change either later. */
export const LAUNCH_DISCOUNT = 0.4;
/** The launch price, rounded DOWN to a whole dollar so the cut is never less than LAUNCH_DISCOUNT ($49 → $29). */
export const launchPriceFor = (priceUSD: number): number => Math.floor(Math.round(priceUSD * (1 - LAUNCH_DISCOUNT) * 100) / 100);

export interface CatalogPlan {
  key: PlanKey;
  name: string;
  description: string;
  sortOrder: number;
  badge: string | null;
  /** "Contact Sales" — no self-serve checkout, assigned to a store by an admin. (None of the four core plans uses it today.) */
  isCustomPricing: boolean;
  monthlyPriceUSD: number | null;
  yearlyPriceUSD: number | null;
  /** Shopify-style "$1/mo for 3 months" — monthly billing only. */
  intro: { priceUSD: number; durationCycles: number } | null;
  gracePeriodDays: number;
  limits: PlanLimits;
}

/** Switches/limits that are OFF/empty on every plan until the feature behind them exists. */
const NOT_OFFERED = {
  advancedAnalyticsAllowed: false,
  marketplaceFeaturedBadge: false,
  slaUptimePercent: null,
} as const;

/** Store banners and paid promotions are dead (banners now live in the theme's hero blocks like Shopify, and Solvexo no
 *  longer runs a central marketplace to place ads on): the limits stay in the schema but are unlimited on every plan
 *  and are never shown or sold. */
const DEAD_LIMITS = { maxActiveStoreBanners: -1, maxActivePromotions: -1 } as const;

export const PLAN_CATALOG: CatalogPlan[] = [
  {
    key: 'basic', name: 'Basic', sortOrder: 1, badge: null, isCustomPricing: false,
    description: 'Everything you need to launch your store and make your first sales.',
    monthlyPriceUSD: 10, yearlyPriceUSD: yearlyPriceFor(10),
    intro: { priceUSD: 1, durationCycles: 3 },
    gracePeriodDays: 3,
    limits: {
      maxProducts: 25, maxStaffAccounts: 1, maxPosLocations: 1, aiCreditsPerMonth: 0,
      transactionFeeRate: 0.02,
      maxMarkets: 3, monthlyEmailSends: 2000, maxB2BCatalogs: 1,
      customDomainAllowed: true, emailCampaignsAllowed: true, advancedSeoToolsAllowed: true,
      abandonedCartRecoveryAllowed: true, loyaltyProgramAllowed: false, customRedirectsAllowed: true,
      seoAiSuggestionsAllowed: false, prioritySupport: false,
      whiteLabelAllowed: false, searchConsoleIntegrationAllowed: false,
      calculatedShippingRatesAllowed: false, digitalMembershipsAllowed: false, digitalLicensesAllowed: false, digitalCoursesAllowed: false, rolloutExperimentsAllowed: false,
      b2bWholesaleAllowed: false, apiWebhooksAllowed: false, dedicatedAccountManager: false, posAllowed: false,
      ...DEAD_LIMITS, ...NOT_OFFERED,
    },
  },
  {
    key: 'grow', name: 'Grow', sortOrder: 2, badge: 'Most Popular', isCustomPricing: false,
    description: 'For growing sellers who want more reach, more staff and marketing tools.',
    monthlyPriceUSD: 49, yearlyPriceUSD: yearlyPriceFor(49),
    intro: { priceUSD: 1, durationCycles: 3 },
    gracePeriodDays: 3,
    limits: {
      maxProducts: -1, maxStaffAccounts: 5, maxPosLocations: 3, aiCreditsPerMonth: 0,
      transactionFeeRate: 0.01,
      maxMarkets: 5, monthlyEmailSends: 10000, maxB2BCatalogs: 3,
      customDomainAllowed: true, emailCampaignsAllowed: true, advancedSeoToolsAllowed: true,
      abandonedCartRecoveryAllowed: true, loyaltyProgramAllowed: true, customRedirectsAllowed: true,
      seoAiSuggestionsAllowed: false, prioritySupport: true,
      whiteLabelAllowed: false, searchConsoleIntegrationAllowed: false,
      calculatedShippingRatesAllowed: false, digitalMembershipsAllowed: true, digitalLicensesAllowed: true, digitalCoursesAllowed: true, rolloutExperimentsAllowed: true,
      b2bWholesaleAllowed: true, apiWebhooksAllowed: false, dedicatedAccountManager: false, posAllowed: true,
      ...DEAD_LIMITS, ...NOT_OFFERED,
    },
  },
  {
    key: 'advanced', name: 'Advanced', sortOrder: 3, badge: null, isCustomPricing: false,
    description: 'For scaling businesses that need advanced selling and brand controls.',
    monthlyPriceUSD: 99, yearlyPriceUSD: yearlyPriceFor(99),
    intro: { priceUSD: 1, durationCycles: 3 },
    gracePeriodDays: 3,
    limits: {
      maxProducts: -1, maxStaffAccounts: 15, maxPosLocations: 10, aiCreditsPerMonth: 0,
      transactionFeeRate: 0.006,
      maxMarkets: 10, monthlyEmailSends: 50000, maxB2BCatalogs: 10,
      customDomainAllowed: true, emailCampaignsAllowed: true, advancedSeoToolsAllowed: true,
      abandonedCartRecoveryAllowed: true, loyaltyProgramAllowed: true, customRedirectsAllowed: true,
      seoAiSuggestionsAllowed: false, prioritySupport: true,
      whiteLabelAllowed: false, searchConsoleIntegrationAllowed: true,
      calculatedShippingRatesAllowed: true, digitalMembershipsAllowed: true, digitalLicensesAllowed: true, digitalCoursesAllowed: true, rolloutExperimentsAllowed: true,
      b2bWholesaleAllowed: true, apiWebhooksAllowed: true, dedicatedAccountManager: false, posAllowed: true,
      ...DEAD_LIMITS, ...NOT_OFFERED,
    },
  },
  {
    key: 'enterprise', name: 'Enterprise', sortOrder: 4, badge: null, isCustomPricing: false,
    description: 'For large and complex businesses — unlimited everything with a dedicated account manager.',
    monthlyPriceUSD: 299, yearlyPriceUSD: yearlyPriceFor(299), intro: null,
    gracePeriodDays: 7,
    limits: {
      maxProducts: -1, maxStaffAccounts: -1, maxPosLocations: -1, aiCreditsPerMonth: 0,
      transactionFeeRate: 0.002,
      maxMarkets: -1, monthlyEmailSends: 200000, maxB2BCatalogs: -1,
      customDomainAllowed: true, emailCampaignsAllowed: true, advancedSeoToolsAllowed: true,
      abandonedCartRecoveryAllowed: true, loyaltyProgramAllowed: true, customRedirectsAllowed: true,
      seoAiSuggestionsAllowed: false, prioritySupport: true,
      whiteLabelAllowed: false, searchConsoleIntegrationAllowed: true,
      calculatedShippingRatesAllowed: true, digitalMembershipsAllowed: true, digitalLicensesAllowed: true, digitalCoursesAllowed: true, rolloutExperimentsAllowed: true,
      b2bWholesaleAllowed: true, apiWebhooksAllowed: true, dedicatedAccountManager: true, posAllowed: true,
      ...DEAD_LIMITS, ...NOT_OFFERED,
    },
  },
];

// ── Limit definitions shared by validation, tier ordering and bullet text ─────

type NumericKey =
  | 'maxProducts' | 'maxStaffAccounts' | 'maxPosLocations' | 'aiCreditsPerMonth'
  | 'maxActiveStoreBanners' | 'maxActivePromotions' | 'maxMarkets' | 'maxB2BCatalogs' | 'monthlyEmailSends';
type FlagKey =
  | 'customDomainAllowed' | 'emailCampaignsAllowed' | 'advancedSeoToolsAllowed'
  | 'abandonedCartRecoveryAllowed' | 'loyaltyProgramAllowed' | 'customRedirectsAllowed'
  | 'seoAiSuggestionsAllowed' | 'prioritySupport' | 'whiteLabelAllowed'
  | 'searchConsoleIntegrationAllowed'
  | 'calculatedShippingRatesAllowed' | 'dedicatedAccountManager'
  | 'digitalMembershipsAllowed' | 'digitalLicensesAllowed' | 'digitalCoursesAllowed' | 'rolloutExperimentsAllowed' | 'b2bWholesaleAllowed' | 'apiWebhooksAllowed' | 'posAllowed';

/** `min` = lowest legal non-unlimited value; `unlimited` = whether -1 means unlimited
 *  (AI credits aren't -1-aware in AiCreditsService, so they must stay a real number). */
const NUMERIC_LIMITS: Record<NumericKey, { label: string; min: number; unlimited: boolean }> = {
  maxProducts:           { label: 'Products', min: 1, unlimited: true },
  maxStaffAccounts:      { label: 'Staff accounts', min: 0, unlimited: true },
  maxPosLocations:       { label: 'POS / inventory locations', min: 1, unlimited: true },
  aiCreditsPerMonth:     { label: 'AI credits per month', min: 0, unlimited: false },
  maxActiveStoreBanners: { label: 'Store banners', min: 1, unlimited: true },
  maxActivePromotions:   { label: 'Active promotions', min: 1, unlimited: true },
  maxMarkets:            { label: 'Selling currencies (markets)', min: 1, unlimited: true },
  maxB2BCatalogs:        { label: 'Wholesale catalogs', min: 1, unlimited: true },
  monthlyEmailSends:     { label: 'Marketing emails per month', min: 0, unlimited: false },
};

/** Feature switches that are real (enforced, or an explicit human promise), in display order. */
export const FLAG_FEATURES: { key: FlagKey; label: string }[] = [
  { key: 'customDomainAllowed', label: 'Custom domain' },
  { key: 'emailCampaignsAllowed', label: 'Email campaigns & marketing automations' },
  { key: 'advancedSeoToolsAllowed', label: 'SEO audit & score tools' },
  { key: 'abandonedCartRecoveryAllowed', label: 'Abandoned cart recovery' },
  { key: 'loyaltyProgramAllowed', label: 'Loyalty & rewards program' },
  { key: 'customRedirectsAllowed', label: 'Custom redirects & canonical rules' },
  { key: 'searchConsoleIntegrationAllowed', label: 'Google Search Console integration' },
  { key: 'calculatedShippingRatesAllowed', label: 'Live carrier shipping rates at checkout' },
  { key: 'b2bWholesaleAllowed', label: 'Wholesale (B2B)' },
  { key: 'digitalMembershipsAllowed', label: 'Memberships' },
  { key: 'digitalLicensesAllowed', label: 'License keys' },
  { key: 'digitalCoursesAllowed', label: 'Courses' },
  { key: 'rolloutExperimentsAllowed', label: 'A/B experiments (Rollouts)' },
  { key: 'apiWebhooksAllowed', label: 'Webhooks & API' },
  { key: 'posAllowed', label: 'Point of sale (POS)' },
  { key: 'prioritySupport', label: 'Priority support' },
  { key: 'dedicatedAccountManager', label: 'Dedicated account manager' },
];

const rank = (n: number) => (n === -1 ? Number.POSITIVE_INFINITY : n);

// ── Validation ───────────────────────────────────────────────────────────────

/** Rules one plan's limits must satisfy on their own. Returns human-readable problems ([] = valid). */
export function validatePlanLimits(limits: Partial<PlanLimits> | undefined | null): string[] {
  const problems: string[] = [];
  if (!limits) return ['Limits are missing.'];
  for (const [key, def] of Object.entries(NUMERIC_LIMITS) as [NumericKey, (typeof NUMERIC_LIMITS)[NumericKey]][]) {
    const v = limits[key];
    if (typeof v !== 'number' || Number.isNaN(v)) { problems.push(`${def.label} is required.`); continue; }
    if (def.unlimited && v === -1) continue;
    if (v < def.min) {
      problems.push(`${def.label} must be ${def.unlimited ? `-1 (unlimited) or at least ${def.min}` : `at least ${def.min}`}.`);
    }
  }
  const fee = limits.transactionFeeRate;
  if (typeof fee !== 'number' || fee < 0 || fee > 0.3) problems.push('Transaction fee must be between 0% and 30%.');
  for (const { key, label } of FLAG_FEATURES) {
    if (typeof limits[key] !== 'boolean') problems.push(`${label} must be on or off.`);
  }
  return problems;
}

/** Each higher plan must include at least what the plan below it includes (and charge no higher fee). */
export function validateTierOrder(lower: { name: string; limits: PlanLimits }, higher: { name: string; limits: PlanLimits }): string[] {
  const problems: string[] = [];
  for (const [key, def] of Object.entries(NUMERIC_LIMITS) as [NumericKey, (typeof NUMERIC_LIMITS)[NumericKey]][]) {
    if (rank(higher.limits[key]) < rank(lower.limits[key])) {
      problems.push(`${higher.name} can't offer fewer "${def.label}" than ${lower.name}.`);
    }
  }
  if (higher.limits.transactionFeeRate > lower.limits.transactionFeeRate) {
    problems.push(`${higher.name} can't charge a higher transaction fee than ${lower.name}.`);
  }
  for (const { key, label } of FLAG_FEATURES) {
    if (lower.limits[key] && !higher.limits[key]) {
      problems.push(`${higher.name} must include "${label}" because ${lower.name} does.`);
    }
  }
  return problems;
}

/** Commercial rules for a plan's prices. Returns problems ([] = valid). */
export function validatePlanPricing(p: {
  isFree?: boolean; isCustomPricing?: boolean;
  monthlyPriceUSD: number | null; yearlyPriceUSD: number | null;
  introOfferEnabled?: boolean; introPriceUSD?: number | null; introDurationCycles?: number | null;
  compareAtMonthlyPriceUSD?: number | null; compareAtYearlyPriceUSD?: number | null;
}): string[] {
  const problems: string[] = [];
  const selfServe = !p.isFree && !p.isCustomPricing;
  if (selfServe && !(typeof p.monthlyPriceUSD === 'number' && p.monthlyPriceUSD > 0)) {
    problems.push('Monthly price must be greater than 0.');
  }
  if (selfServe && typeof p.monthlyPriceUSD === 'number' && typeof p.yearlyPriceUSD === 'number') {
    const full = p.monthlyPriceUSD * 12;
    if (p.yearlyPriceUSD > full) problems.push(`Yearly price ($ ${p.yearlyPriceUSD}) can't be more than 12 months at the monthly price ($ ${full}).`);
    if (p.yearlyPriceUSD < full * 0.5) problems.push(`Yearly price ($ ${p.yearlyPriceUSD}) can't be more than 50% below 12 months at the monthly price ($ ${full}).`);
  }
  if (p.introOfferEnabled) {
    if (p.introPriceUSD == null || p.introDurationCycles == null) problems.push('The intro offer needs both a price and a number of months.');
    else if (typeof p.monthlyPriceUSD === 'number' && p.introPriceUSD >= p.monthlyPriceUSD) problems.push('The intro price must be lower than the regular monthly price.');
    else if (p.introDurationCycles < 1) problems.push('The intro offer must last at least 1 month.');
  }
  if (p.compareAtMonthlyPriceUSD != null && !(typeof p.monthlyPriceUSD === 'number' && p.compareAtMonthlyPriceUSD > p.monthlyPriceUSD)) {
    problems.push('The "was" monthly price must be higher than the monthly price.');
  }
  if (p.compareAtYearlyPriceUSD != null && !(typeof p.yearlyPriceUSD === 'number' && p.compareAtYearlyPriceUSD > p.yearlyPriceUSD)) {
    problems.push('The "was" yearly price must be higher than the yearly price.');
  }
  return problems;
}

/** Throws if the shipped catalog itself is inconsistent — called at boot so a bad
 *  catalog edit fails the deploy instead of reaching sellers. */
export function assertCatalogValid(catalog: CatalogPlan[] = PLAN_CATALOG): void {
  const problems: string[] = [];
  const keys = new Set<string>();
  const sorted = [...catalog].sort((a, b) => a.sortOrder - b.sortOrder);
  for (const plan of sorted) {
    if (keys.has(plan.key)) problems.push(`Duplicate plan key "${plan.key}".`);
    keys.add(plan.key);
    problems.push(...validatePlanLimits(plan.limits).map(m => `${plan.name}: ${m}`));
    problems.push(...validatePlanPricing({
      isCustomPricing: plan.isCustomPricing, monthlyPriceUSD: plan.monthlyPriceUSD, yearlyPriceUSD: plan.yearlyPriceUSD,
      introOfferEnabled: !!plan.intro, introPriceUSD: plan.intro?.priceUSD ?? null, introDurationCycles: plan.intro?.durationCycles ?? null,
    }).map(m => `${plan.name}: ${m}`));
  }
  for (let i = 1; i < sorted.length; i++) problems.push(...validateTierOrder(sorted[i - 1], sorted[i]));
  for (const plan of sorted) {
    if (!plan.isCustomPricing && plan.monthlyPriceUSD != null && plan.yearlyPriceUSD !== yearlyPriceFor(plan.monthlyPriceUSD)) {
      problems.push(`${plan.name}: yearly price must apply the uniform ${YEARLY_DISCOUNT * 100}% yearly discount ($ ${yearlyPriceFor(plan.monthlyPriceUSD)}).`);
    }
  }
  if (sorted.filter(p => !p.isCustomPricing).length < 1) problems.push('At least one self-serve plan is required.');
  if (problems.length) throw new Error(`Invalid platform plan catalog:\n - ${problems.join('\n - ')}`);
}

// ── Feature bullets — generated from the limits, never typed by hand ─────────

const money = (n: number) => n.toLocaleString('en-US');
const percent = (rate: number) => `${Number((rate * 100).toFixed(2))}%`;

/** The marketing lines for a plan, derived from its real limits so text and enforcement
 *  can never disagree. A plan above another lists "Everything in <lower>" and then only
 *  what is new or bigger; the first plan lists everything. */
export function buildFeatureBullets(
  plan: { limits: PlanLimits },
  previous?: { name: string; limits: PlanLimits } | null,
): string[] {
  const l = plan.limits;
  const p = previous?.limits;
  const lines: string[] = [];
  if (previous) lines.push(`Everything in ${previous.name}, plus:`);

  const changed = (key: NumericKey | 'transactionFeeRate') => !p || p[key] !== l[key];

  if (changed('maxProducts')) lines.push(l.maxProducts === -1 ? 'Unlimited products' : `Up to ${money(l.maxProducts)} products`);
  if (changed('maxStaffAccounts') && l.maxStaffAccounts !== 0) {
    lines.push(l.maxStaffAccounts === -1 ? 'Unlimited staff accounts' : `${money(l.maxStaffAccounts)} staff account${l.maxStaffAccounts === 1 ? '' : 's'}`);
  }
  if (changed('maxPosLocations')) {
    lines.push(l.maxPosLocations === -1 ? 'Unlimited POS & inventory locations' : `${money(l.maxPosLocations)} POS / inventory location${l.maxPosLocations === 1 ? '' : 's'}`);
  }
  // AI credits and AI SEO suggestions are not offered (v6), so no plan advertises them.
  if (changed('maxMarkets')) lines.push(l.maxMarkets === -1 ? 'Sell in unlimited currencies' : `Sell in up to ${money(l.maxMarkets)} currencies`);
  // Store banners and promotions are dead (see DEAD_LIMITS) and are never advertised.
  if (changed('monthlyEmailSends') && l.monthlyEmailSends > 0) lines.push(`${money(l.monthlyEmailSends)} marketing emails a month`);
  if (l.b2bWholesaleAllowed && changed('maxB2BCatalogs')) lines.push(l.maxB2BCatalogs === -1 ? 'Unlimited wholesale catalogs' : `${money(l.maxB2BCatalogs)} wholesale catalog${l.maxB2BCatalogs === 1 ? '' : 's'}`);
  for (const { key, label } of FLAG_FEATURES) {
    if (l[key] && !(p && p[key])) lines.push(label);
  }
  if (changed('transactionFeeRate')) lines.push(`${percent(l.transactionFeeRate)} third-party gateway fee`);
  return lines;
}
