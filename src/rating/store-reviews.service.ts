/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, HttpException, HttpStatus, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { UploadService } from '../upload/upload.service';
import { assertFileSignature } from '../upload/upload-file-validation';
import { verifyStoreOwnershipStrict } from '../common/store-ownership.util';
import { storefrontOrigin } from '../common/storefront-origin.util';
import { StoreReviewSettings, StoreReviewSettingsDocument } from './schema/store-review-settings.schema';
import { ReviewFormSettings, resolveReviewForm, validateReviewFormPatch } from './store-review-settings.util';
import { signReviewOrderToken, verifyReviewOrderToken } from './review-link-token.util';
import { cleanSubmission, reviewUploadFolder, SERVICE_CHOICE_PREFIX } from './review-link-submit.util';
import { applyReviewFields } from './review-fields.util';
import { ContactFormField, validateContactAnswers } from '../store-contact/contact-form-fields.util';
import { SubmitLinkReviewDto } from './dto/store-review.dto';
import { StorePagesService } from '../store-pages/store-pages.service';
import { RatingService } from './rating.service';
import { ReviewRequestsService } from './review-requests.service';
import type { SectionType } from '../common/schemas/section.schema';

const DELIVERED = ['delivered', 'completed'];
/** The page the common review link opens: an ordinary store page (slug `review`) holding a Review form section. */
export const REVIEW_PAGE_SLUG = 'review';
/** A flood of link reviews into one store (a bot that gets past the other checks) stops here. */
const MAX_LINK_REVIEWS_PER_HOUR = 100;
const MAX_PHOTOS_PER_STORE_PER_HOUR = 200;
const PHOTO_EXT = ['jpg', 'jpeg', 'png', 'webp', 'gif'];
const PHOTO_MAX_BYTES = 5 * 1024 * 1024;

@Injectable()
export class StoreReviewsService {
  constructor(
    private readonly databaseService: DatabaseService,
    @InjectModel(StoreReviewSettings.name) private readonly settingsModel: Model<StoreReviewSettingsDocument>,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly uploadService?: UploadService,
    @Optional() private readonly storePages?: StorePagesService,
    @Optional() private readonly ratings?: RatingService,
    @Optional() private readonly requests?: ReviewRequestsService,
  ) {}

  private static readonly photoCounts = new Map<string, { at: number; n: number }>();

  private get r() { return this.databaseService.repositories; }

  // ── Seller ────────────────────────────────────────────────────────────────

  private async loadForm(storeId: string): Promise<ReviewFormSettings> {
    const saved = await this.settingsModel.findOne({ storeId }).lean();
    return resolveReviewForm(saved as any);
  }

  /** The fields the seller built on one Review form section, or null when that section has none. */
  private async sectionFields(storeId: string, sectionId: string | undefined): Promise<ContactFormField[] | null> {
    if (!sectionId || !/^[a-f0-9]{24}$/i.test(sectionId)) return null;
    const pick = (sections?: any[]): ContactFormField[] | null => {
      const sec = (sections ?? []).find((x) => String(x?._id) === sectionId && x.type === 'review_form' && x.enabled !== false);
      return Array.isArray(sec?.settings?.fields) ? sec.settings.fields : null;
    };
    const page: any = await this.r.storePageModel
      .findOne({ storeId, isDelete: false, $or: [{ 'sections._id': sectionId }, { 'themeTemplates.sections._id': sectionId }] })
      .select('sections themeTemplates.sections').lean();
    if (page) {
      const fromPage = pick(page.sections) ?? (page.themeTemplates ?? []).map((t: any) => pick(t?.sections)).find(Boolean) ?? null;
      if (fromPage) return fromPage;
    }
    const tpl: any = await this.r.collectionTemplateModel?.findOne({ storeId, 'sections._id': sectionId }).select('sections').lean();
    return tpl ? pick(tpl.sections) : null;
  }

  /** The form settings plus the common link the seller shares. */
  async getSettings(storeId: string, sellerId: string) {
    const store: any = await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    const form = await this.loadForm(storeId);
    const page: any = await this.r.storePageModel.findOne({ storeId, slug: REVIEW_PAGE_SLUG, isDelete: false }).select('status sections themeTemplates.sections').lean();
    // Once the seller edits the fields in Customize, the popup's question switches no longer drive the review page.
    const customFields = !!page && [page.sections, ...(page.themeTemplates ?? []).map((t: any) => t?.sections)]
      .some((list: any) => (list ?? []).some((s: any) => s?.type === 'review_form' && Array.isArray(s.settings?.fields)));
    return { success: true, data: { form, link: { url: `${storefrontOrigin(store)}/${REVIEW_PAGE_SLUG}` }, page: { exists: !!page, published: page?.status === 'published', pageId: page ? String(page._id) : null }, customFields } };
  }

  /**
   * Makes the page the common link opens (`/review`) once: an ordinary, published store page with a Review form section, so the seller
   * edits its look in Customize like any other page. An existing page with that address is left untouched.
   */
  async ensureReviewPage(storeId: string, sellerId: string) {
    const store: any = await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    const url = `${storefrontOrigin(store)}/${REVIEW_PAGE_SLUG}`;
    const find = () => this.r.storePageModel.findOne({ storeId, slug: REVIEW_PAGE_SLUG, isDelete: false }).select('status').lean() as Promise<any>;
    const existing = await find();
    if (existing) return { success: true, created: false, data: { pageId: String(existing._id), published: existing.status === 'published', url } };
    if (!this.storePages) throw new BadRequestException('Pages are not available right now');

    let pageId: string;
    try {
      const created: any = await this.storePages.createPage(storeId, sellerId, { title: 'Write a review', slug: REVIEW_PAGE_SLUG } as any);
      pageId = String(created.data._id);
    } catch (e) {
      if (e instanceof ConflictException) { // two clicks at once: the other one made it
        const now = await find();
        if (now) return { success: true, created: false, data: { pageId: String(now._id), published: now.status === 'published', url } };
      }
      throw e;
    }
    try {
      await this.storePages.updateSections(storeId, sellerId, pageId, {
        sections: [{ type: 'review_form' as SectionType, settings: { heading: 'Tell us how we did', intro: 'It takes a minute. Your review helps other shoppers.' }, blocks: [] }],
      } as any);
      await this.storePages.publish(storeId, sellerId, pageId);
      // A form page has nothing to offer a search engine.
      await this.r.storePageModel.updateOne({ _id: pageId, storeId }, { $set: { 'seo.noindex': true } }).catch(() => undefined);
    } catch (e) {
      // Never leave a half-made page behind: the next click would find it and show a blank page.
      await this.r.storePageModel.updateOne({ _id: pageId, storeId }, { $set: { isDelete: true } }).catch(() => undefined);
      throw e;
    }
    return { success: true, created: true, data: { pageId, published: true, url } };
  }

  /**
   * Is there a "Customer reviews" section on the site the visitors see? `live` = on a published page, `draft_only` = added but not
   * published yet, `missing` = nowhere. Looks at the home page, the store's pages and the product / collection templates.
   */
  async siteCheck(storeId: string, sellerId: string) {
    await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    const pages: any[] = await this.r.storePageModel.find({ storeId, isDelete: false }).select('type title status sections draft.sections themeTemplates.sections themeTemplates.draftSections').lean();
    const has = (list: any) => Array.isArray(list) && list.some((s: any) => s?.type === 'customer_reviews' && s?.enabled !== false);
    const where: { title: string; state: 'live' | 'draft' }[] = [];
    for (const p of pages) {
      const title = p.type === 'home' ? 'Home page' : String(p.title ?? 'Page');
      const published = p.type === 'home' || p.status === 'published';
      const live = published && (has(p.sections) || (p.themeTemplates ?? []).some((t: any) => has(t.sections)));
      const draft = has(p.draft?.sections) || (p.themeTemplates ?? []).some((t: any) => has(t.draftSections));
      if (live) where.push({ title, state: 'live' });
      else if (draft || has(p.sections)) where.push({ title, state: 'draft' });
    }
    const templates: any[] = await this.r.collectionTemplateModel.find({ storeId }).select('resourceType templateKey status sections draft.sections').lean().catch(() => []);
    for (const t of templates) {
      const title = `${t.resourceType === 'product' ? 'Product' : t.resourceType === 'collection' ? 'Collection' : String(t.resourceType)} page`;
      if (t.status === 'published' && has(t.sections)) where.push({ title, state: 'live' });
      else if (has(t.draft?.sections) || has(t.sections)) where.push({ title, state: 'draft' });
    }
    const status = where.some((w) => w.state === 'live') ? 'live' : where.length ? 'draft_only' : 'missing';
    return { success: true, data: { status, pages: where } };
  }

  async saveSettings(storeId: string, sellerId: string, body: unknown) {
    await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    const patch = validateReviewFormPatch(body);
    const current = await this.loadForm(storeId);
    const merged = { ...current, ...patch };
    if (merged.commentRequired && !merged.askComment) throw new BadRequestException('A required comment must be asked');
    if (Object.keys(patch).length) {
      await this.settingsModel.findOneAndUpdate({ storeId }, { $set: patch }, { upsert: true, new: true, setDefaultsOnInsert: true });
    }
    return { success: true, data: { form: merged } };
  }

  /** A link for ONE order: opens a form that already knows the order, so the review is marked "Verified purchase". */
  async orderLink(storeId: string, sellerId: string, orderId: string) {
    const store: any = await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    if (!/^[a-f0-9]{24}$/i.test(orderId)) throw new NotFoundException('Order not found');
    const order: any = await this.r.orderModel.findOne({ _id: orderId, isDelete: false }).select('sellerOrders.storeId').lean();
    if (!order || !(order.sellerOrders ?? []).some((so: any) => String(so.storeId) === storeId)) throw new NotFoundException('Order not found');
    const token = signReviewOrderToken(orderId, storeId);
    return { success: true, data: { url: `${storefrontOrigin(store)}/review?o=${encodeURIComponent(token)}` } };
  }

  // ── Public (no login) ─────────────────────────────────────────────────────

  private async publicStore(storeId: string) {
    if (!/^[a-f0-9]{24}$/i.test(storeId)) throw new NotFoundException('Store not found');
    const store: any = await this.r.storeModel.findOne({ _id: storeId, isDelete: false }).select('name logo logoUrl slug primaryDomain sellerId').lean();
    if (!store) throw new NotFoundException('Store not found');
    return store;
  }

  /** The sale a link was made for (order, appointment or in-store sale), with the part that belongs to this store. */
  private async orderFor(token: string | undefined, storeId: string) {
    if (!token) return null;
    const t = verifyReviewOrderToken(token);
    if (!t || t.storeId !== storeId) throw new BadRequestException('This review link is not valid any more');
    const gone = () => new BadRequestException('This review link is not valid any more');
    const ref = `${t.kind}:${t.orderId}`;
    if (t.kind === 'booking') {
      const b: any = await this.r.bookingModel.findOne({ _id: t.orderId, storeId }).select('serviceId status customerName').lean();
      if (!b || b.status !== 'completed') throw gone();
      return { kind: t.kind, ref, orderId: null as string | null, items: [{ serviceId: String(b.serviceId), status: 'completed' }] as any[], buyerName: String(b.customerName ?? '').trim() };
    }
    if (t.kind === 'sale') {
      const sale: any = await this.r.saleModel.findOne({ _id: t.orderId, storeId }).select('status items customerId').lean();
      if (!sale || !['completed', 'partially_refunded'].includes(sale.status)) throw gone();
      const c: any = sale.customerId ? await this.r.posCustomerModel.findOne({ _id: sale.customerId, storeId }).select('name').lean() : null;
      const lines = (sale.items ?? []).filter((i: any) => i.productId).map((i: any) => ({ productId: String(i.productId), status: 'completed' }));
      return { kind: t.kind, ref, orderId: null as string | null, items: lines as any[], buyerName: String(c?.name ?? '').trim() };
    }
    const order: any = await this.r.orderModel.findOne({ _id: t.orderId, isDelete: false }).select('userId sellerOrders').lean();
    const so = (order?.sellerOrders ?? []).find((s: any) => String(s.storeId) === storeId);
    if (!order || !so) throw new BadRequestException('This review link is not valid any more');
    const user: any = order.userId ? await this.r.userModel.findById(order.userId).select('name').lean() : null;
    return { kind: t.kind, ref, orderId: t.orderId as string | null, items: (so.items ?? []).filter((i: any) => i.status !== 'cancelled') as any[], buyerName: String(user?.name ?? '').trim() };
  }

  /** Everything the public form needs: the seller's settings, the product list, and (for an order link) that order's products. */
  async publicForm(storeId: string, orderToken?: string, wantAbout = false) {
    const store = await this.publicStore(storeId);
    const form = await this.loadForm(storeId);
    if (!form.enabled) return { success: true, data: { enabled: false, store: { name: store.name } } };
    const order = await this.orderFor(orderToken, storeId);
    const productFilter: any = { storeId, isDelete: false, status: 'active' };
    if (order) productFilter._id = { $in: [...new Set(order.items.map((i: any) => String(i.productId)))].filter((id) => /^[a-f0-9]{24}$/i.test(id)) };
    const orderServiceIds = (order?.items ?? []).map((i: any) => i.serviceId).filter(Boolean);
    const showProducts = !!order || form.askProduct || wantAbout;
    const products: any[] = showProducts ? await this.r.productModel.find(productFilter).select('name images').sort({ name: 1 }).limit(300).lean() : [];
    const services: any[] = orderServiceIds.length
      ? await this.r.bookableServiceModel.find({ _id: { $in: orderServiceIds }, storeId }).select('name images').lean()
      : !order && (form.askProduct || wantAbout)
        ? await this.r.bookableServiceModel.find({ storeId, isDelete: false, status: 'active' }).select('name images').sort({ name: 1 }).limit(100).lean()
        : [];
    let reviewed: string[] = [];
    let storeReviewed = false;
    if (order) {
      const match = order.orderId ? { $or: [{ orderId: order.orderId }, { requestRef: order.ref }] } : { requestRef: order.ref };
      const done: any[] = await this.r.ratingModel.find({ storeId, isDelete: false, ...match }).select('productId serviceId kind').lean();
      reviewed = [
        ...done.filter((d) => d.productId).map((d) => String(d.productId)),
        ...done.filter((d) => d.serviceId).map((d) => `${SERVICE_CHOICE_PREFIX}${String(d.serviceId)}`),
      ];
      storeReviewed = done.some((d) => d.kind === 'store');
    }
    const { enabled, ...visible } = form;
    return {
      success: true,
      data: {
        enabled: true,
        store: { name: store.name, logo: store.logo ?? store.logoUrl ?? null },
        form: visible,
        // Services share the list with products; an order link is about that order's products only.
        products: [
          ...products.map((p) => ({ id: String(p._id), name: p.name, image: p.images?.[0] ?? null })),
          ...services.map((s) => ({ id: `${SERVICE_CHOICE_PREFIX}${String(s._id)}`, name: s.name, image: s.images?.[0] ?? null })),
        ],
        order: order ? { buyerName: order.buyerName, reviewedProductIds: reviewed, storeReviewed } : null,
      },
    };
  }

  /**
   * The reviews a "Customer reviews" section shows. Only approved reviews; by default only the ones the seller switched on
   * (`mode=selected`), or every approved one (`mode=all`). Never the contact the person typed.
   */
  async publicList(storeId: string, query: { mode?: string; kind?: string; minRating?: string; limit?: string }) {
    await this.publicStore(storeId);
    const filter: any = { storeId, isDelete: false, status: 'published', rating: { $ne: null } };
    if (query.mode !== 'all') filter.showOnSite = true;
    if (query.kind === 'store') filter.kind = 'store';
    else if (query.kind === 'product') filter.kind = { $nin: ['store', 'service'] };
    const min = Number(query.minRating);
    if (Number.isInteger(min) && min >= 1 && min <= 5) filter.rating = { $gte: min };
    const limit = Math.min(24, Math.max(1, Math.floor(Number(query.limit)) || 6));
    const { ratingModel, userModel, productModel } = this.r;

    const [rows, agg] = await Promise.all([
      ratingModel.find(filter).sort({ createdAt: -1 }).limit(limit).lean() as Promise<any[]>,
      ratingModel.aggregate([{ $match: filter }, { $group: { _id: null, sum: { $sum: '$rating' }, count: { $sum: 1 } } }]),
    ]);
    const userIds = [...new Set(rows.map((r) => r.userId).filter(Boolean))];
    const productIds = [...new Set(rows.map((r) => r.productId).filter(Boolean))];
    const serviceIds = [...new Set(rows.map((r) => r.serviceId).filter(Boolean))];
    const services: any[] = serviceIds.length ? await this.r.bookableServiceModel.find({ _id: { $in: serviceIds } }).select('name').lean() : [];
    const serviceName = new Map<string, string>(services.map((s): [string, string] => [String(s._id), String(s.name ?? '')]));
    const [users, products] = await Promise.all([
      userIds.length ? (userModel.find({ _id: { $in: userIds } }).select('name').lean() as Promise<any[]>) : [],
      productIds.length ? (productModel.find({ _id: { $in: productIds } }).select('name').lean() as Promise<any[]>) : [],
    ]);
    const userName = new Map<string, string>(users.map((u): [string, string] => [String(u._id), String(u.name ?? '')]));
    const productName = new Map<string, string>(products.map((p): [string, string] => [String(p._id), String(p.name ?? '')]));
    const count = agg[0]?.count ?? 0;
    return {
      success: true,
      data: {
        stats: { count, average: count ? Math.round((agg[0].sum / count) * 10) / 10 : 0 },
        reviews: rows.map((r) => ({
          id: String(r._id),
          name: r.isAnonymous ? '' : (r.userId ? userName.get(String(r.userId)) : r.reviewerName) || '',
          rating: r.rating,
          comment: r.comments?.[0]?.text ?? '',
          media: r.media ?? [],
          verified: !!r.isVerifiedPurchase,
          createdAt: r.createdAt,
          productName: r.serviceId ? serviceName.get(String(r.serviceId)) ?? null : r.productId ? productName.get(String(r.productId)) ?? null : null,
          reply: r.sellerReply?.text ?? null,
        })),
      },
    };
  }

  /** One photo for a review: only an image, checked by its bytes, small, and limited per store per hour. */
  async uploadPhoto(storeId: string, file: any, sectionId?: string) {
    await this.publicStore(storeId);
    const form = await this.loadForm(storeId);
    const fields = await this.sectionFields(storeId, sectionId);
    const askPhotos = fields ? applyReviewFields(form, fields).form.askPhotos : form.askPhotos;
    if (!form.enabled || !askPhotos) throw new BadRequestException('Photos are not accepted on this form');
    if (!this.uploadService) throw new BadRequestException('Uploads are not available');
    if (!file?.buffer) throw new BadRequestException('Choose a photo first');
    const name = String(file.originalname ?? 'photo').replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 120);
    const ext = (name.split('.').pop() ?? '').toLowerCase();
    if (!PHOTO_EXT.includes(ext) || !String(file.mimetype ?? '').startsWith('image/')) throw new BadRequestException('Use a photo (jpg, png, webp or gif)');
    if (file.size > PHOTO_MAX_BYTES) throw new BadRequestException('The photo is larger than 5 MB');
    assertFileSignature({ originalname: name, mimetype: file.mimetype, buffer: file.buffer, size: file.size });
    const now = Date.now();
    const c = StoreReviewsService.photoCounts.get(storeId);
    if (c && now - c.at < 3_600_000) {
      if (c.n >= MAX_PHOTOS_PER_STORE_PER_HOUR) throw new HttpException('Too many photos right now. Please try again later.', HttpStatus.TOO_MANY_REQUESTS);
      c.n += 1;
    } else StoreReviewsService.photoCounts.set(storeId, { at: now, n: 1 });
    const up = await this.uploadService.uploadFile({ ...file, originalname: name }, { folder: reviewUploadFolder(storeId), maxDimension: 1600 });
    return { success: true, data: { url: up.url } };
  }

  async submit(storeId: string, dto: SubmitLinkReviewDto) {
    const store = await this.publicStore(storeId);
    const saved = await this.loadForm(storeId);
    if (!saved.enabled) throw new BadRequestException('This store is not collecting reviews through a link right now');
    const fields = await this.sectionFields(storeId, dto.sectionId);
    const built = fields ? applyReviewFields(saved, fields) : null;
    const form = built ? built.form : saved;

    // Honeypot: a filled hidden field means a bot. It gets the same friendly answer and nothing is stored.
    const OK = { success: true, message: 'Thank you! Your review was sent.', data: { thankYouTitle: form.thankYouTitle, thankYouText: form.thankYouText, redirectUrl: form.redirectUrl || null } };
    if (dto.website && dto.website.trim()) return OK;

    const { ratingModel, productModel } = this.r;
    const recent = await ratingModel.countDocuments({ storeId, source: { $in: ['link', 'order_link'] }, createdAt: { $gte: new Date(Date.now() - 3_600_000) } });
    if (recent >= MAX_LINK_REVIEWS_PER_HOUR) throw new HttpException('Too many reviews are coming in right now. Please try again in a while.', HttpStatus.TOO_MANY_REQUESTS);

    const order = await this.orderFor(dto.orderToken, storeId);
    const clean = cleanSubmission(dto, form, storeId, order, built ? { name: built.nameRequired, contact: built.contactRequired } : {});
    if (built) {
      if (built.photosRequired && !clean.media.length) throw new BadRequestException('Please add a photo');
      if (built.aboutRequired && !clean.productId) throw new BadRequestException('Choose what your review is about');
      // The seller's own questions, checked like a contact form: the labels come from the saved form, never from the visitor.
      const answers = (Array.isArray(dto.answers) ? dto.answers : []).map((a: any) => ({ fieldId: a?.questionId, value: a?.value }));
      clean.extraAnswers = validateContactAnswers(built.custom, answers).clean.map((a) => ({ question: a.label, answer: a.value }));
    }

    let productId = clean.productId;
    if (!order && !form.askProduct) productId = null;
    let serviceId: string | null = null;
    if (productId?.startsWith(SERVICE_CHOICE_PREFIX)) {
      serviceId = productId.slice(SERVICE_CHOICE_PREFIX.length);
      productId = null;
      if (order && !order.items.some((i: any) => i.serviceId === serviceId)) throw new BadRequestException('That service is not in this order');
      // A service the customer already had stays reviewable even if the store stopped offering it.
      const s: any = await this.r.bookableServiceModel.findOne({ _id: serviceId, storeId, ...(order ? {} : { isDelete: false, status: 'active' }) }).select('_id').lean();
      if (!s) throw new BadRequestException('Choose a service from the list');
    }
    if (productId) {
      const p: any = await productModel.findOne({ _id: productId, storeId, isDelete: false, status: 'active' }).select('_id').lean();
      if (!p) throw new BadRequestException('Choose a product from the list');
      if (order && !order.items.some((i: any) => String(i.productId) === productId)) throw new BadRequestException('That product is not in this order');
    }

    const kind = serviceId ? 'service' : productId ? 'product' : 'store';
    // One review per person per target: a service is its own target, so its id is part of the key.
    const contactKey = order
      ? `${order.ref}${productId ? `:${productId}` : serviceId ? `:svc:${serviceId}` : ''}`
      : clean.contact ? `${clean.contact.key}${serviceId ? `:svc:${serviceId}` : ''}` : null;
    const verified = !!order && order.items.some((i: any) => DELIVERED.includes(i.status) && (!productId || String(i.productId) === productId));
    // Verified buyers can go live at once when the seller chose so, whatever rating they gave.
    const publishNow = verified && !!(await this.requests?.autoSettings(storeId))?.autoPublishVerified;

    let doc: any;
    try {
      doc = await ratingModel.create({
        userId: null, productId, serviceId, storeId, kind,
        source: order ? 'order_link' : 'link',
        orderId: order?.orderId ?? null,
        requestRef: order?.ref ?? null,
        reviewerName: clean.name, reviewerContact: clean.contact?.value ?? null, contactKey,
        rating: clean.rating,
        comments: clean.comment ? [{ text: clean.comment, createdAt: new Date() }] : [],
        media: clean.media, extraAnswers: clean.extraAnswers,
        isAnonymous: false, isVerifiedPurchase: verified,
        status: publishNow ? 'published' : 'pending',
      });
    } catch (e: any) {
      if (e?.code === 11000) throw new ConflictException(serviceId ? 'You have already reviewed this service.' : productId ? 'You have already reviewed this product.' : 'You have already reviewed this store.');
      throw e;
    }

    // The request engine stops reminding about this sale; neither step may fail the visitor's request.
    if (order) await this.requests?.markReviewed(storeId, order.kind, order.ref.slice(order.kind.length + 1)).catch(() => undefined);
    if (publishNow) await this.ratings?.recalc(productId, storeId).catch(() => undefined);

    // Tell the owner (bell + their notification settings). Never fails the visitor's request.
    this.notifications?.notify({
      recipientId: String(store.sellerId), recipientRole: 'seller', storeId,
      type: NOTIFICATION_TYPES.REVIEW_SUBMITTED,
      title: `New ${clean.rating}-star review from ${clean.name}`,
      body: clean.comment ? (clean.comment.length > 160 ? `${clean.comment.slice(0, 157)}…` : clean.comment) : publishNow ? 'Published.' : 'Waiting for your approval.',
      data: { link: `/store/${storeId}/reviews`, reviewId: String(doc._id) },
    } as any).catch(() => undefined);

    return OK;
  }
}
