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
import { cleanSubmission, reviewUploadFolder } from './review-link-submit.util';
import { SubmitLinkReviewDto } from './dto/store-review.dto';

const DELIVERED = ['delivered', 'completed'];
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
  ) {}

  private static readonly photoCounts = new Map<string, { at: number; n: number }>();

  private get r() { return this.databaseService.repositories; }

  // ── Seller ────────────────────────────────────────────────────────────────

  private async loadForm(storeId: string): Promise<ReviewFormSettings> {
    const saved = await this.settingsModel.findOne({ storeId }).lean();
    return resolveReviewForm(saved as any);
  }

  /** The form settings plus the common link the seller shares. */
  async getSettings(storeId: string, sellerId: string) {
    const store: any = await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    const form = await this.loadForm(storeId);
    return { success: true, data: { form, link: { url: `${storefrontOrigin(store)}/review` } } };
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

  /** The order a link was made for, with the part that belongs to this store. */
  private async orderFor(token: string | undefined, storeId: string) {
    if (!token) return null;
    const t = verifyReviewOrderToken(token);
    if (!t || t.storeId !== storeId) throw new BadRequestException('This review link is not valid any more');
    const order: any = await this.r.orderModel.findOne({ _id: t.orderId, isDelete: false }).select('userId sellerOrders').lean();
    const so = (order?.sellerOrders ?? []).find((s: any) => String(s.storeId) === storeId);
    if (!order || !so) throw new BadRequestException('This review link is not valid any more');
    const user: any = order.userId ? await this.r.userModel.findById(order.userId).select('name').lean() : null;
    return { orderId: t.orderId, items: (so.items ?? []) as any[], buyerName: String(user?.name ?? '').trim() };
  }

  /** Everything the public form needs: the seller's settings, the product list, and (for an order link) that order's products. */
  async publicForm(storeId: string, orderToken?: string) {
    const store = await this.publicStore(storeId);
    const form = await this.loadForm(storeId);
    if (!form.enabled) return { success: true, data: { enabled: false, store: { name: store.name } } };
    const order = await this.orderFor(orderToken, storeId);
    const productFilter: any = { storeId, isDelete: false, status: 'active' };
    if (order) productFilter._id = { $in: [...new Set(order.items.map((i: any) => String(i.productId)))].filter((id) => /^[a-f0-9]{24}$/i.test(id)) };
    const showProducts = !!order || form.askProduct;
    const products: any[] = showProducts ? await this.r.productModel.find(productFilter).select('name images').sort({ name: 1 }).limit(300).lean() : [];
    let reviewed: string[] = [];
    let storeReviewed = false;
    if (order) {
      const done: any[] = await this.r.ratingModel.find({ storeId, orderId: order.orderId, isDelete: false }).select('productId kind').lean();
      reviewed = done.filter((d) => d.productId).map((d) => String(d.productId));
      storeReviewed = done.some((d) => d.kind === 'store');
    }
    const { enabled, ...visible } = form;
    return {
      success: true,
      data: {
        enabled: true,
        store: { name: store.name, logo: store.logo ?? store.logoUrl ?? null },
        form: visible,
        products: products.map((p) => ({ id: String(p._id), name: p.name, image: p.images?.[0] ?? null })),
        order: order ? { buyerName: order.buyerName, reviewedProductIds: reviewed, storeReviewed } : null,
      },
    };
  }

  /** One photo for a review. Only an image, checked by its bytes, small, and limited per store per hour. */
  async uploadPhoto(storeId: string, file: any) {
    await this.publicStore(storeId);
    const form = await this.loadForm(storeId);
    if (!form.enabled || !form.askPhotos) throw new BadRequestException('Photos are not accepted on this form');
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
    const form = await this.loadForm(storeId);
    if (!form.enabled) throw new BadRequestException('This store is not collecting reviews through a link right now');

    // Honeypot: a filled hidden field means a bot. It gets the same friendly answer and nothing is stored.
    const OK = { success: true, message: 'Thank you! Your review was sent.', data: { thankYouTitle: form.thankYouTitle, thankYouText: form.thankYouText, redirectUrl: form.redirectUrl || null } };
    if (dto.website && dto.website.trim()) return OK;

    const { ratingModel, productModel } = this.r;
    const recent = await ratingModel.countDocuments({ storeId, source: { $in: ['link', 'order_link'] }, createdAt: { $gte: new Date(Date.now() - 3_600_000) } });
    if (recent >= MAX_LINK_REVIEWS_PER_HOUR) throw new HttpException('Too many reviews are coming in right now. Please try again in a while.', HttpStatus.TOO_MANY_REQUESTS);

    const order = await this.orderFor(dto.orderToken, storeId);
    const clean = cleanSubmission(dto, form, storeId, order);

    let productId = clean.productId;
    if (!order && !form.askProduct) productId = null;
    if (productId) {
      const p: any = await productModel.findOne({ _id: productId, storeId, isDelete: false, status: 'active' }).select('_id').lean();
      if (!p) throw new BadRequestException('Choose a product from the list');
      if (order && !order.items.some((i: any) => String(i.productId) === productId)) throw new BadRequestException('That product is not in this order');
    }

    const kind = productId ? 'product' : 'store';
    const contactKey = order ? `order:${order.orderId}${productId ? `:${productId}` : ''}` : clean.contact!.key;
    const verified = !!order && order.items.some((i: any) => DELIVERED.includes(i.status) && (!productId || String(i.productId) === productId));

    let doc: any;
    try {
      doc = await ratingModel.create({
        userId: null, productId, storeId, kind,
        source: order ? 'order_link' : 'link',
        orderId: order?.orderId ?? null,
        reviewerName: clean.name, reviewerContact: clean.contact?.value ?? null, contactKey,
        rating: clean.rating,
        comments: clean.comment ? [{ text: clean.comment, createdAt: new Date() }] : [],
        media: clean.media, extraAnswers: clean.extraAnswers,
        isAnonymous: false, isVerifiedPurchase: verified,
        status: 'pending', // a review that came in through a link always waits for the seller
      });
    } catch (e: any) {
      if (e?.code === 11000) throw new ConflictException(productId ? 'You have already reviewed this product.' : 'You have already reviewed this store.');
      throw e;
    }

    // Tell the owner (bell + their notification settings). Never fails the visitor's request.
    this.notifications?.notify({
      recipientId: String(store.sellerId), recipientRole: 'seller', storeId,
      type: NOTIFICATION_TYPES.REVIEW_SUBMITTED,
      title: `New ${clean.rating}-star review from ${clean.name}`,
      body: clean.comment ? (clean.comment.length > 160 ? `${clean.comment.slice(0, 157)}…` : clean.comment) : 'Waiting for your approval.',
      data: { link: `/store/${storeId}/reviews`, reviewId: String(doc._id) },
    } as any).catch(() => undefined);

    return OK;
  }
}
