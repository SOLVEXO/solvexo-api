/* eslint-disable prettier/prettier */
import { SellerPlatformSubscriptionsService } from './seller-platform-subscriptions.service';
import { EntitlementsService } from './entitlements.service';
import { DatabaseService } from '../database/databaseservice';

const DAY = 24 * 60 * 60 * 1000;

const BASIC = { _id: 'plan-basic', key: 'basic', name: 'Basic', isFree: false, monthlyPriceUSD: 6, trialDays: 0, limits: { maxProducts: 25, maxStaffAccounts: 1, customDomainAllowed: true, emailCampaignsAllowed: true, loyaltyProgramAllowed: false, apiWebhooksAllowed: false, transactionFeeRate: 2, aiCreditsPerMonth: 100 } };
const GROW = { _id: 'plan-grow', key: 'grow', name: 'Grow', isFree: false, monthlyPriceUSD: 29, trialDays: 14, limits: { maxProducts: -1, maxStaffAccounts: 5, customDomainAllowed: true, emailCampaignsAllowed: true, loyaltyProgramAllowed: true, apiWebhooksAllowed: false, transactionFeeRate: 1, aiCreditsPerMonth: 500 } };
const ADVANCED = { ...GROW, _id: 'plan-adv', key: 'advanced', name: 'Advanced', trialDays: 0 };

describe('Plan-wise trial — store creation', () => {
  let service: SellerPlatformSubscriptionsService;
  let created: any;
  let trialSettings: any;

  function setup(settings: any = { enabled: true, durationDays: 3 }) {
    created = null;
    trialSettings = settings;
    const plans: any[] = [BASIC, GROW, ADVANCED];
    const subModel = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(async (doc: any) => { created = doc; return doc; }),
    };
    const planModel = {
      // findOne by _id (desired plan) or by key ('basic' fallback) or { isFree: true }
      findOne: jest.fn().mockImplementation(async (q: any) => {
        if (q._id) return plans.find((p) => p._id === q._id) ?? null;
        if (q.key) return plans.find((p) => p.key === q.key) ?? null;
        return null;
      }),
    };
    const seller = { stripeCustomerId: null, platformTrialUsedAt: null, save: jest.fn().mockResolvedValue(undefined) };
    const db = {
      repositories: {
        sellerPlatformSubscriptionModel: subModel,
        platformPlanModel: planModel,
        platformTrialSettingsModel: { findOneAndUpdate: jest.fn().mockResolvedValue(trialSettings) },
        sellerModel: { findById: jest.fn().mockResolvedValue(seller) },
        storeModel: { updateOne: jest.fn().mockResolvedValue({}) },
      },
    } as unknown as DatabaseService;
    service = new SellerPlatformSubscriptionsService(db, { customerExists: jest.fn() } as any, { log: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any);
  }

  beforeEach(() => setup());

  it('no plan chosen: the store gets the Basic trial (Basic plan, platform default days)', async () => {
    await service.ensureDefaultSubscription('store-1', 'seller-1');
    expect(created.status).toBe('trialing');
    expect(created.trialPlanId).toBe('plan-basic');
    expect(created.platformPlanId).toBeNull();
    expect(created.amountUSD).toBe(0);
    expect(Math.round((created.trialEndsAt.getTime() - Date.now()) / DAY)).toBe(3);
  });

  it('a paid plan with its own trial days: that plan, its days, still no payment and no active plan', async () => {
    await service.ensureDefaultSubscription('store-1', 'seller-1', 'plan-grow');
    expect(created.status).toBe('trialing');
    expect(created.trialPlanId).toBe('plan-grow');
    expect(created.platformPlanId).toBeNull();
    expect(Math.round((created.trialEndsAt.getTime() - Date.now()) / DAY)).toBe(14);
  });

  it('a paid plan with 0 trial days falls back to the Basic trial', async () => {
    await service.ensureDefaultSubscription('store-1', 'seller-1', 'plan-adv');
    expect(created.trialPlanId).toBe('plan-basic');
    expect(Math.round((created.trialEndsAt.getTime() - Date.now()) / DAY)).toBe(3);
  });

  it('Basic with trial days set uses those days', async () => {
    (BASIC as any).trialDays = 7;
    try {
      await service.ensureDefaultSubscription('store-1', 'seller-1');
      expect(created.trialPlanId).toBe('plan-basic');
      expect(Math.round((created.trialEndsAt.getTime() - Date.now()) / DAY)).toBe(7);
    } finally {
      (BASIC as any).trialDays = 0;
    }
  });

  it('an unknown plan id is treated like no plan (Basic trial)', async () => {
    await service.ensureDefaultSubscription('store-1', 'seller-1', 'does-not-exist');
    expect(created.trialPlanId).toBe('plan-basic');
  });

  it('an existing subscription is never replaced (trial is once per store)', async () => {
    setup();
    (service as any).db.repositories.sellerPlatformSubscriptionModel.findOne.mockResolvedValue({ _id: 'old' });
    const res = await service.ensureDefaultSubscription('store-1', 'seller-1', 'plan-grow');
    expect(res).toEqual({ _id: 'old' });
    expect(created).toBeNull();
  });
});

describe('Plan-wise trial — limits while trialing', () => {
  const leanFindOne = (value: any) => jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(value) });

  function make(subscription: any) {
    const plans: any = { 'plan-grow': GROW, 'plan-basic': BASIC };
    const db = {
      repositories: {
        sellerPlatformSubscriptionModel: { findOne: leanFindOne(subscription) },
        platformPlanModel: {
          findById: jest.fn().mockImplementation((id: string) => ({ lean: jest.fn().mockResolvedValue(plans[id] ?? null) })),
          findOne: leanFindOne(null),
          find: jest.fn().mockReturnValue({ sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([BASIC, GROW]) }) }),
        },
        productModel: { countDocuments: jest.fn().mockResolvedValue(0) },
        staffMemberModel: { countDocuments: jest.fn().mockResolvedValue(0) },
        employeeModel: { countDocuments: jest.fn().mockResolvedValue(0) },
        storeLocationModel: { countDocuments: jest.fn().mockResolvedValue(0) },
        aiCreditsWalletModel: { findOne: leanFindOne(null) },
      },
    } as unknown as DatabaseService;
    return new EntitlementsService(db);
  }

  it('a Basic trial gets Basic limits, not open access, and no custom domain', async () => {
    const limits = await make({ storeId: 's', status: 'trialing', platformPlanId: null, trialPlanId: 'plan-basic' }).getLimits('s');
    expect(limits.maxProducts).toBe(25);
    expect(limits.maxStaffAccounts).toBe(1);
    expect(limits.loyaltyProgramAllowed).toBe(false);
    expect(limits.apiWebhooksAllowed).toBe(false);
    expect(limits.customDomainAllowed).toBe(false);
    expect(limits.transactionFeeRate).toBe(2);
  });

  it('a Grow trial gets Grow limits (loyalty on, still no API access)', async () => {
    const limits = await make({ storeId: 's', status: 'trialing', platformPlanId: null, trialPlanId: 'plan-grow' }).getLimits('s');
    expect(limits.maxProducts).toBe(-1);
    expect(limits.loyaltyProgramAllowed).toBe(true);
    expect(limits.apiWebhooksAllowed).toBe(false);
    expect(limits.customDomainAllowed).toBe(false);
  });

  it('an old trial without a trial plan keeps the open-access behaviour', async () => {
    const limits = await make({ storeId: 's', status: 'trialing', platformPlanId: null, trialPlanId: null }).getLimits('s');
    expect(limits.maxProducts).toBe(-1);
    expect(limits.apiWebhooksAllowed).toBe(true);
  });

  it('once the trial is over (trial_ended) the trial plan no longer grants anything', async () => {
    const limits = await make({ storeId: 's', status: 'trial_ended', platformPlanId: null, trialPlanId: 'plan-grow' }).getLimits('s');
    expect(limits.maxProducts).not.toBe(-1);
    expect(limits.loyaltyProgramAllowed).toBe(false);
  });

  it('the summary names the trial after its plan', async () => {
    const summary = await make({ storeId: 's', status: 'trialing', platformPlanId: null, trialPlanId: 'plan-grow' }).getEntitlementsSummary('s');
    expect(summary.currentPlanName).toBe('Grow trial');
    expect(summary.currentPlanId).toBeNull();
  });
});
