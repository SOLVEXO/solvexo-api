/* eslint-disable prettier/prettier */
import { Types } from 'mongoose';
import { DemoStoresService } from './demo-stores.service';

/**
 * The generator's own logic: it drives the real seller-facing services (which have their own tests), so this checks
 * the orchestration — what is created, in what order, what it answers, and that a failure half-way removes the store
 * (and only a seller account this run created).
 */
describe('DemoStoresService', () => {
  const id = () => new Types.ObjectId().toString();
  const ok = (data: any = { _id: id() }) => jest.fn().mockResolvedValue({ success: true, data });
  const model = (extra: Record<string, any> = {}) => ({
    create: jest.fn().mockImplementation(async (doc: any) => ({ _id: new Types.ObjectId(), ...doc })),
    findOne: jest.fn().mockReturnValue({ sort: () => ({ select: () => ({ lean: async () => null }) }), select: () => ({ lean: async () => null }), then: (r: any) => r(null) }),
    exists: jest.fn().mockResolvedValue(null), updateOne: jest.fn().mockResolvedValue({}), deleteOne: jest.fn().mockResolvedValue({}), deleteMany: jest.fn().mockResolvedValue({}),
    find: jest.fn().mockReturnValue({ sort: () => ({ select: () => ({ lean: async () => [] }) }), select: () => ({ lean: async () => [] }) }),
    ...extra,
  });

  function build(opts: { existingSeller?: boolean; failAt?: 'pages' | 'services' } = {}) {
    const sellerDoc = { _id: new Types.ObjectId(), email: 'owner@example.com' };
    const repos: Record<string, any> = {
      sellerModel: model({ findOne: jest.fn().mockResolvedValue(opts.existingSeller ? sellerDoc : null) }),
      storeModel: model(), platformPlanModel: model({ findOne: jest.fn().mockReturnValue({ sort: () => ({ select: () => ({ lean: async () => ({ _id: 'plan1' }) }) }) }) }),
      categoryModel: model({ findOne: jest.fn().mockReturnValue({ sort: () => ({ select: () => ({ lean: async () => ({ _id: 'cat1' }) }) }), select: () => ({ lean: async () => ({ _id: 'cat1' }) }) }) }),
      productModel: model(), productVariantModel: model(), bookingModel: model(), sellerPlatformSubscriptionModel: model(), storeThemeModel: model(),
      storePageModel: model(), blogModel: model(), blogPostModel: model(), bookableServiceModel: model(), serviceAvailabilityModel: model(), servicePackageModel: model(),
    };
    const pages = { ensureHomePage: jest.fn().mockResolvedValue({ _id: id() }), updateSections: jest.fn().mockResolvedValue({}), publish: jest.fn().mockResolvedValue({}), createPage: opts.failAt === 'pages' ? jest.fn().mockRejectedValue(new Error('slug taken')) : ok(), updatePage: jest.fn().mockResolvedValue({}) };
    const services = { createService: opts.failAt === 'services' ? jest.fn().mockRejectedValue(new Error('no address')) : ok(), setAvailability: jest.fn().mockResolvedValue({}), createPackage: jest.fn().mockResolvedValue({}) };
    const deps = {
      db: { repositories: repos }, activity: { log: jest.fn().mockResolvedValue(undefined) }, adminConfig: { getEnabledCurrencies: jest.fn().mockResolvedValue([{ code: 'USD' }, { code: 'PKR' }]) },
      themes: { installTheme: ok(), activateTheme: jest.fn().mockResolvedValue({}) }, pages,
      blog: { createBlog: ok(), createPost: ok(), updatePost: jest.fn().mockResolvedValue({}), updateContent: jest.fn().mockResolvedValue({}), publish: jest.fn().mockResolvedValue({}) },
      services, providers: { create: ok() }, bookingSettings: { update: jest.fn().mockResolvedValue({}) }, reviews: { create: jest.fn().mockResolvedValue({ success: true }) },
      memberships: { createPlan: jest.fn().mockResolvedValue({}) }, subscriptions: { ensureDefaultSubscription: jest.fn().mockResolvedValue({}), adminAssignPlan: jest.fn().mockResolvedValue({}) },
      providerModel: model(), settingsModel: model(), reviewModel: model(),
    };
    const svc = new DemoStoresService(deps.db as any, deps.activity as any, deps.adminConfig as any, deps.themes as any, deps.pages as any, deps.blog as any, deps.services as any, deps.providers as any, deps.bookingSettings as any, deps.reviews as any, deps.memberships as any, deps.subscriptions as any, deps.providerModel as any, deps.settingsModel as any, deps.reviewModel as any);
    return { svc, deps, repos };
  }

  beforeAll(() => { process.env.FRONTEND_URL = 'https://www.solvexo.store'; });

  it('refuses an unknown kind and a missing owner e-mail', async () => {
    const { svc } = build();
    await expect(svc.create('admin1', { kind: 'nope', sellerEmail: 'a@b.co' })).rejects.toThrow(/Unknown demo store kind/);
    await expect(svc.create('admin1', { kind: 'skin-clinic', sellerEmail: 'not-an-email' })).rejects.toThrow(/e-mail/);
  });

  it('builds the whole clinic for a new seller and answers with the storefront address', async () => {
    const { svc, deps, repos } = build();
    const res = await svc.create('admin1', { kind: 'skin-clinic', sellerEmail: 'Owner@Example.com' });

    expect(repos.sellerModel.create).toHaveBeenCalledWith(expect.objectContaining({ email: 'owner@example.com', role: 'seller', isVerified: true }));
    expect(repos.storeModel.create).toHaveBeenCalledWith(expect.objectContaining({ slug: 'noor-skin-aesthetics', baseCurrency: 'PKR', demoKind: 'skin-clinic', privacyMode: 'public', status: 'active' }));
    expect(deps.subscriptions.adminAssignPlan).toHaveBeenCalledWith('admin1', expect.any(String), 'plan1', expect.any(String));
    expect(deps.themes.installTheme).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.objectContaining({ themeDefinitionId: 'theme-08-service' }));
    expect(deps.themes.activateTheme).toHaveBeenCalledTimes(1);
    // home + 5 pages, each written then published
    expect(deps.pages.createPage).toHaveBeenCalledTimes(5);
    expect(deps.pages.updateSections).toHaveBeenCalledTimes(6);
    expect(deps.pages.publish).toHaveBeenCalledTimes(6);
    expect(deps.blog.publish).toHaveBeenCalledTimes(3);
    expect(deps.services.createService).toHaveBeenCalledTimes(7);
    expect(deps.services.createService.mock.calls[0][2]).toEqual(expect.objectContaining({ currency: 'PKR', locationTypes: ['in_person'], paymentMode: 'pay_later', status: 'active', images: [expect.stringMatching(/^https:\/\/www\.solvexo\.store\/demo\/skin-clinic\//)] }));
    expect(deps.services.setAvailability).toHaveBeenCalledTimes(7);
    expect(deps.services.setAvailability.mock.calls[0][3].weeklyRules).toHaveLength(6);
    expect(deps.services.createPackage).toHaveBeenCalledTimes(5);
    expect(deps.providers.create).toHaveBeenCalledTimes(3);
    expect(deps.bookingSettings.update).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.objectContaining({ allowGuest: true }));
    // every review sits on a completed appointment
    expect(repos.bookingModel.create).toHaveBeenCalledTimes(6);
    expect(repos.bookingModel.create.mock.calls.every((c: any[]) => c[0].status === 'completed' && c[0].customerName)).toBe(true);
    expect(deps.reviews.create).toHaveBeenCalledTimes(6);
    expect(repos.productModel.create).toHaveBeenCalledTimes(3);
    expect(repos.productVariantModel.create).toHaveBeenCalledTimes(3);
    expect(deps.memberships.createPlan).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ name: 'Glow Club', type: 'recurring' }));

    expect(res).toEqual(expect.objectContaining({ slug: 'noor-skin-aesthetics', storefrontUrl: 'https://noor-skin-aesthetics.solvexo.store', sellerEmail: 'owner@example.com', sellerCreated: true }));
    expect(res.counts).toEqual({ pages: 5, posts: 3, services: 7, packages: 5, providers: 3, reviews: 6, products: 3, plans: 1 });
    expect(repos.storeModel.deleteOne).not.toHaveBeenCalled();
  });

  it('reuses an existing seller account and never creates a second one', async () => {
    const { svc, repos } = build({ existingSeller: true });
    const res = await svc.create('admin1', { kind: 'skin-clinic', sellerEmail: 'owner@example.com' });
    expect(repos.sellerModel.create).not.toHaveBeenCalled();
    expect(res.sellerCreated).toBe(false);
  });

  it('removes the half-built store (and a seller it created) when a step fails', async () => {
    const { svc, repos } = build({ failAt: 'services' });
    await expect(svc.create('admin1', { kind: 'skin-clinic', sellerEmail: 'owner@example.com' })).rejects.toThrow('no address');
    expect(repos.storeModel.deleteOne).toHaveBeenCalledTimes(1);
    expect(repos.storePageModel.deleteMany).toHaveBeenCalledTimes(1);
    expect(repos.bookableServiceModel.deleteMany).toHaveBeenCalledTimes(1);
    expect(repos.sellerModel.deleteOne).toHaveBeenCalledTimes(1);
  });

  it('keeps an existing seller account when a step fails', async () => {
    const { svc, repos } = build({ existingSeller: true, failAt: 'pages' });
    await expect(svc.create('admin1', { kind: 'skin-clinic', sellerEmail: 'owner@example.com' })).rejects.toThrow('slug taken');
    expect(repos.storeModel.deleteOne).toHaveBeenCalledTimes(1);
    expect(repos.sellerModel.deleteOne).not.toHaveBeenCalled();
  });
});
