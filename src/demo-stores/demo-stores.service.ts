/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { randomBytes } from 'crypto';
import * as bcrypt from 'bcrypt';
import { DatabaseService } from '../database/databaseservice';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { AdminConfigService } from '../admin-config/admin-config.service';
import { StoreThemeService } from '../store-theme/store-theme.service';
import { StorePagesService } from '../store-pages/store-pages.service';
import { StoreBlogService } from '../store-blog/store-blog.service';
import { BookableServicesService } from '../bookings/bookable-services.service';
import { BookingProvidersService } from '../bookings/booking-providers.service';
import { BookingSettingsService } from '../bookings/booking-settings.service';
import { BookingReviewsService } from '../bookings/booking-reviews.service';
import { MembershipsService } from '../memberships/memberships.service';
import { SellerPlatformSubscriptionsService } from '../platform-plans/seller-platform-subscriptions.service';
import { ServiceProvider, ServiceProviderDocument } from '../bookings/schemas/service-provider.schema';
import { BookingSettings, BookingSettingsDocument } from '../bookings/schemas/booking-settings.schema';
import { BookingReview, BookingReviewDocument } from '../bookings/schemas/booking-review.schema';
import { ProductType } from '../products/schemas/product.schema';
import { resolveTools, ProductType as StoreProductType } from '../store/schemas/store.schema';
import { DEMO_STORES, demoAssetsBaseUrl } from './demo-store-catalog';
import type { DemoStoreContent } from './demo-store.types';

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'store';

/**
 * Super Admin "demo stores": one click builds a complete, public example store (store + theme + pages + blog +
 * bookable services with hours, doctors/staff, packages, reviews, products and a members' plan) from a content
 * definition in `content/`. The store is a normal store owned by a normal seller account, so it can be opened,
 * edited and shown to prospects exactly like a customer's store. The photos it points at live in the web app's
 * `/demo/<kind>/` folder; nothing is uploaded here.
 */
@Injectable()
export class DemoStoresService {
  private readonly log = new Logger('DemoStores');
  constructor(
    private readonly db: DatabaseService,
    private readonly activity: ActivityLogService,
    private readonly adminConfig: AdminConfigService,
    private readonly themes: StoreThemeService,
    private readonly pages: StorePagesService,
    private readonly blog: StoreBlogService,
    private readonly services: BookableServicesService,
    private readonly providers: BookingProvidersService,
    private readonly bookingSettings: BookingSettingsService,
    private readonly reviews: BookingReviewsService,
    private readonly memberships: MembershipsService,
    private readonly subscriptions: SellerPlatformSubscriptionsService,
    @InjectModel(ServiceProvider.name) private readonly providerModel: Model<ServiceProviderDocument>,
    @InjectModel(BookingSettings.name) private readonly settingsModel: Model<BookingSettingsDocument>,
    @InjectModel(BookingReview.name) private readonly reviewModel: Model<BookingReviewDocument>,
  ) {}
  private get r() { return this.db.repositories as any; }

  /** The kinds an admin can create, and the demo stores that already exist. */
  async list() {
    const kinds = Object.entries(DEMO_STORES).map(([key, def]) => { const c = def(() => ''); return { key, name: c.name, description: c.description, storeName: c.store.name }; });
    const rows: any[] = await this.r.storeModel.find({ demoKind: { $ne: null }, isDelete: false }).sort({ createdAt: -1 }).select('name slug demoKind sellerId createdAt').lean();
    const sellers: any[] = rows.length ? await this.r.sellerModel.find({ _id: { $in: rows.map((s) => s.sellerId) } }).select('email name').lean() : [];
    const byId = new Map(sellers.map((s) => [String(s._id), s]));
    return {
      kinds,
      assetsBaseUrl: demoAssetsBaseUrl(),
      stores: rows.map((s) => ({ id: String(s._id), name: s.name, slug: s.slug, kind: s.demoKind, storefrontUrl: this.storefrontUrl(s.slug), sellerEmail: byId.get(String(s.sellerId))?.email ?? null, createdAt: s.createdAt })),
    };
  }

  /**
   * Builds the store for `kind`, owned by the seller account with `sellerEmail` (created if it does not exist; that
   * person signs in with the e-mail code like any seller). Everything is created through the same services the
   * seller dashboard uses, so every rule (slugs, section validation, service hours...) applies. On any failure the
   * half-built store is removed again.
   */
  async create(adminId: string, body: any) {
    const kind = String(body?.kind ?? '').trim();
    const def = DEMO_STORES[kind];
    if (!def) throw new BadRequestException('Unknown demo store kind');
    const email = String(body?.sellerEmail ?? '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BadRequestException('Give the e-mail of the seller account that will own the demo store');

    const base = `${demoAssetsBaseUrl()}/demo/${kind}`;
    const content = def((file) => `${base}/${file}`);

    const enabled = await this.adminConfig.getEnabledCurrencies();
    const currency = enabled.find((c: any) => c.code === content.store.currency)?.code ?? enabled[0]?.code;
    if (!currency) throw new BadRequestException('No currencies are enabled on the platform yet');

    // ── Seller ──
    let seller: any = await this.r.sellerModel.findOne({ email, role: 'seller', isDelete: { $ne: true } });
    let sellerCreated = false;
    if (!seller) {
      seller = await this.r.sellerModel.create({
        name: content.store.name, email, role: 'seller', isVerified: true, isOnboarded: true, status: 'active',
        password: await bcrypt.hash(randomBytes(24).toString('hex'), 10),
      });
      sellerCreated = true;
    }
    const sellerId = String(seller._id);

    // ── Store ──
    const productTypes = content.store.productTypes as StoreProductType[];
    const store: any = await this.r.storeModel.create({
      sellerId, name: content.store.name, slug: await this.uniqueSlug(content.store.slug), logo: content.store.logo,
      description: content.store.description, tagline: content.store.tagline, contactEmail: content.store.contactEmail, contactPhone: content.store.contactPhone,
      baseCurrency: currency, enabledCurrencies: [currency], country: content.store.country, timezone: content.store.timezone,
      productTypes, enabledTools: resolveTools(productTypes), status: 'active', reviewedAt: new Date(), privacyMode: 'public', isDelete: false,
      demoKind: kind,
    });
    const storeId = String(store._id);
    const counts = { pages: 0, posts: 0, services: 0, packages: 0, providers: 0, reviews: 0, products: 0, plans: 0 };

    try {
      await this.r.sellerModel.updateOne({ _id: sellerId }, { $set: { isOnboarded: true } });
      await this.givePlan(adminId, storeId, sellerId, content);

      // ── Theme (installed from the definition's own look, then made live) ──
      const installed: any = await this.themes.installTheme(storeId, sellerId, { themeDefinitionId: content.theme.themeDefinitionId, theme: content.theme.theme, header: content.theme.header, footer: content.theme.footer } as any);
      await this.themes.activateTheme(storeId, sellerId, String(installed.data._id));

      // ── Pages (home first, then the custom pages, each published) ──
      const home: any = await this.pages.ensureHomePage(storeId);
      await this.pages.updateSections(storeId, sellerId, String(home._id), { sections: content.home } as any);
      await this.pages.publish(storeId, sellerId, String(home._id));
      for (const p of content.pages) {
        const created: any = await this.pages.createPage(storeId, sellerId, { slug: p.slug, title: p.title });
        const pageId = String(created.data._id);
        if (p.seoTitle || p.seoDescription) await this.pages.updatePage(storeId, sellerId, pageId, { seo: { metaTitle: p.seoTitle, metaDescription: p.seoDescription } } as any);
        await this.pages.updateSections(storeId, sellerId, pageId, { sections: p.sections } as any);
        await this.pages.publish(storeId, sellerId, pageId);
        counts.pages++;
      }

      // ── Blog ──
      const blog: any = await this.blog.createBlog(storeId, sellerId, { title: content.blog.title });
      for (const post of content.blog.posts) {
        const created: any = await this.blog.createPost(storeId, sellerId, { blogId: String(blog.data._id), title: post.title, slug: post.slug, excerpt: post.excerpt, coverImage: post.coverImage, authorName: post.authorName } as any);
        const postId = String(created.data._id);
        await this.blog.updatePost(storeId, sellerId, postId, { tags: post.tags } as any);
        await this.blog.updateContent(storeId, sellerId, postId, { content: post.content } as any);
        await this.blog.publish(storeId, sellerId, postId);
        counts.posts++;
      }

      // ── Bookable services, hours, packages, staff, settings ──
      const address = { addressLine1: content.store.name, city: content.store.country === 'PK' ? 'Lahore' : '-', phone: content.store.contactPhone };
      const serviceIds = new Map<string, string>();
      for (const s of content.services) {
        const res: any = await this.services.createService(sellerId, storeId, {
          name: s.name, description: s.description, images: [`${base}/${s.image}`], durationMinutes: s.minutes, price: s.price, currency,
          locationTypes: ['in_person'], inPersonAddress: address, paymentMode: 'pay_later', bufferMinutes: s.buffer ?? 0, minNoticeHours: s.minNoticeHours ?? 0,
          cancellationWindowHours: 24, status: 'active',
        } as any);
        const id = String(res.data._id);
        serviceIds.set(s.name, id);
        await this.services.setAvailability(sellerId, storeId, id, { weeklyRules: content.hours.days.map((d) => ({ dayOfWeek: d, startTime: content.hours.start, endTime: content.hours.end })), exceptions: [] } as any);
        counts.services++;
      }
      for (const p of content.packages) {
        const serviceId = serviceIds.get(p.service);
        if (!serviceId) continue;
        await this.services.createPackage(sellerId, storeId, serviceId, { name: p.name, sessionsCount: p.sessions, price: p.price, validityDays: p.validityDays } as any);
        counts.packages++;
      }
      const providerIds = new Map<string, string>();
      for (const p of content.providers) {
        const res: any = await this.providers.create(sellerId, storeId, { name: p.name, image: `${base}/${p.image}`, serviceIds: p.services.map((n) => serviceIds.get(n)).filter(Boolean) as string[] });
        providerIds.set(p.name, String(res.data._id));
        counts.providers++;
      }
      await this.bookingSettings.update(sellerId, storeId, content.bookingSettings);

      // ── Reviews: a finished appointment per review, then the review itself (the same path a customer uses) ──
      for (const rv of content.reviews) {
        const serviceId = serviceIds.get(rv.service);
        if (!serviceId) continue;
        const date = new Date(Date.now() - rv.daysAgo * 86_400_000); date.setUTCHours(0, 0, 0, 0);
        const booking: any = await this.r.bookingModel.create({
          serviceId, sellerId, storeId, buyerId: new Types.ObjectId().toString(), date, startTime: '11:00', endTime: '12:00', locationType: 'in_person',
          providerId: providerIds.get(rv.provider) ?? null, customerName: rv.customer, status: 'completed', createdBy: 'seller',
          price: content.services.find((s) => s.name === rv.service)?.price ?? 0, currency, amountPaid: 0, balanceDue: 0,
        });
        await this.reviews.create(booking, { rating: rv.rating, comment: rv.comment });
        counts.reviews++;
      }

      // ── Products (a small retail shelf) ──
      counts.products = await this.seedProducts(sellerId, storeId, currency, content, base);

      // ── Members' plan ──
      if (content.membership) {
        await this.memberships.createPlan(storeId, content.membership);
        counts.plans++;
      }
    } catch (e) {
      this.log.error(`Demo store "${kind}" failed: ${(e as Error)?.message}`);
      await this.rollback(storeId, sellerCreated ? sellerId : null);
      throw e;
    }

    void this.activity.log({ storeId, category: 'store', action: 'demo_store_created', description: `Demo store "${content.store.name}" (${kind}) created for ${email}`, actorId: adminId, actorRole: 'admin', targetId: storeId, targetType: 'store' } as any).catch(() => undefined);
    return { id: storeId, name: content.store.name, slug: store.slug, storefrontUrl: this.storefrontUrl(store.slug), sellerEmail: email, sellerCreated, counts };
  }

  /** The best paid plan, given free of charge (a "complimentary" plan, visible as such in Billing), so nothing in the demo is locked. */
  private async givePlan(adminId: string, storeId: string, sellerId: string, content: DemoStoreContent) {
    try { await this.subscriptions.ensureDefaultSubscription(storeId, sellerId); } catch (e) { this.log.warn(`Default subscription failed: ${(e as Error)?.message}`); }
    const plan: any = await this.r.platformPlanModel.findOne({ status: 'active', isDelete: false, isFree: { $ne: true }, isCustomPricing: { $ne: true } }).sort({ sortOrder: -1, monthlyPriceUSD: -1 }).select('_id').lean();
    if (!plan) return;
    try { await this.subscriptions.adminAssignPlan(adminId, storeId, String(plan._id), `Solvexo demo store (${content.name})`); }
    catch (e) { this.log.warn(`Complimentary plan failed: ${(e as Error)?.message}`); }
  }

  private async seedProducts(sellerId: string, storeId: string, currency: string, content: DemoStoreContent, base: string) {
    const category: any = await this.r.categoryModel.findOne({ isDelete: { $ne: true }, status: { $ne: 'inactive' }, storeId: null }).sort({ sortOrder: 1 }).select('_id').lean()
      ?? await this.r.categoryModel.findOne({ isDelete: { $ne: true } }).select('_id').lean();
    if (!category) return 0;
    let n = 0;
    for (const p of content.products) {
      const product: any = await this.r.productModel.create({
        sellerId, storeId, name: p.name, slug: `${slugify(p.name)}-${++n}`, description: p.description,
        productType: ProductType.PHYSICAL, type: 'physical', categoryId: String(category._id), status: 'active', isDelete: false, tags: ['clinic'], images: [`${base}/${p.image}`],
      });
      await this.r.productVariantModel.create({ productId: String(product._id), storeId, sku: p.sku, price: p.price, currency, options: [], stock: p.stock, unlimitedStock: false, isDefault: true, status: 'active', isDelete: false });
    }
    return n;
  }

  private async rollback(storeId: string, newSellerId: string | null) {
    const byStore = { storeId };
    const jobs: Promise<unknown>[] = [
      this.r.storeModel.deleteOne({ _id: storeId }), this.r.sellerPlatformSubscriptionModel.deleteMany(byStore), this.r.storeThemeModel.deleteMany(byStore), this.r.storePageModel.deleteMany(byStore),
      this.r.blogModel.deleteMany(byStore), this.r.blogPostModel.deleteMany(byStore), this.r.bookableServiceModel.deleteMany(byStore), this.r.serviceAvailabilityModel.deleteMany(byStore),
      this.r.servicePackageModel.deleteMany(byStore), this.r.bookingModel.deleteMany(byStore), this.r.productVariantModel.deleteMany(byStore), this.r.productModel.deleteMany(byStore),
      this.providerModel.deleteMany(byStore), this.settingsModel.deleteMany(byStore), this.reviewModel.deleteMany(byStore), this.r.ratingModel?.deleteMany(byStore) ?? Promise.resolve(),
    ];
    if (newSellerId) jobs.push(this.r.sellerModel.deleteOne({ _id: newSellerId }));
    await Promise.allSettled(jobs);
  }

  private async uniqueSlug(base: string) {
    for (let i = 0; i < 8; i++) {
      const slug = i === 0 ? base : `${base}-${randomBytes(2).toString('hex')}`;
      if (!(await this.r.storeModel.exists({ slug }))) return slug;
    }
    throw new BadRequestException('Could not pick a store address');
  }

  /** `https://<slug>.<root domain>` where the root domain comes from FRONTEND_URL (localhost keeps `/<slug>`). */
  private storefrontUrl(slug: string) {
    const base = (process.env.FRONTEND_URL || 'https://www.solvexo.store').replace(/\/+$/, '');
    try {
      const url = new URL(base);
      if (url.hostname === 'localhost' || /^\d+(\.\d+){3}$/.test(url.hostname)) return `${base}/${slug}`;
      url.hostname = `${slug}.${url.hostname.replace(/^www\./, '')}`;
      return url.toString().replace(/\/+$/, '');
    } catch { return `${base}/${slug}`; }
  }
}
