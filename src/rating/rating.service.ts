import { loadStoreClock, storeStartOfMonth } from '../common/store-timezone.util';
import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { DatabaseService } from '@/database/databaseservice';
import { AddReviewDto } from './dto/add-review.dto';
import { EditReviewDto } from './dto/edit-review.dto';
import { SellerReplyDto } from './dto/seller-reply.dto';
import { assertReviewMedia } from './review-media.util';
import { LoyaltyService } from '@/loyalty/loyalty.service';

const DELIVERED_ITEM_STATUSES = ['delivered', 'completed'];

@Injectable()
export class RatingService {
  constructor(
    private databaseService: DatabaseService,
    private loyaltyService: LoyaltyService,
  ) {}

  private get r() {
    return this.databaseService.repositories;
  }

  // ── HELPERS ───────────────────────────────────────────────────────────────

  // Admins can moderate any store's reviews; sellers only their own.
  private async verifyStoreAccess(
    storeId: string,
    userId: string,
    role: string,
  ) {
    const { storeModel } = this.r;
    const filter: any = { _id: storeId, isDelete: false };
    if (role !== 'admin') filter.sellerId = userId;

    const store = await storeModel.findOne(filter);
    if (!store) throw new ForbiddenException('Store not found or unauthorized');
    return store;
  }

  private async findReviewOrThrow(reviewId: string) {
    const { ratingModel } = this.r;
    const review = await ratingModel.findOne({
      _id: reviewId,
      isDelete: false,
    });
    if (!review) throw new NotFoundException('Review not found');
    return review;
  }

  // Recomputes from scratch instead of incrementing — avoids drift after
  // edits/deletes and keeps Product.averageRating/ratingSum always correct.
  // Only 'published' reviews count — a pending review (moderation-enabled
  // stores) hasn't earned public trust yet, and a rejected one never should.
  private async recalcProductRating(productId: string | null | undefined) {
    // A review of the whole store (kind 'store') has no product.
    if (!productId) return;
    const { productModel, ratingModel } = this.r;

    const agg = await ratingModel.aggregate([
      { $match: { productId, isDelete: false, rating: { $ne: null }, status: 'published' } },
      { $group: { _id: null, sum: { $sum: '$rating' }, count: { $sum: 1 } } },
    ]);

    const sum = agg[0]?.sum ?? 0;
    const count = agg[0]?.count ?? 0;
    const average = count > 0 ? parseFloat((sum / count).toFixed(2)) : 0;

    await productModel.findByIdAndUpdate(productId, {
      ratingSum: sum,
      averageRating: average,
      totalRatings: count,
    });
  }

  // Same recompute-from-scratch approach as recalcProductRating, but scoped
  // to Rating.storeId (denormalized from Product.storeId at review-create
  // time) so Store.averageRating/reviewCount stay correct across stores that
  // sell many products.
  private async recalcStoreRating(storeId: string | null | undefined) {
    if (!storeId) return;
    const { storeModel, ratingModel } = this.r;

    const agg = await ratingModel.aggregate([
      { $match: { storeId, isDelete: false, rating: { $ne: null }, status: 'published' } },
      { $group: { _id: null, sum: { $sum: '$rating' }, count: { $sum: 1 } } },
    ]);

    const sum = agg[0]?.sum ?? 0;
    const count = agg[0]?.count ?? 0;
    const average = count > 0 ? parseFloat((sum / count).toFixed(2)) : 0;

    await storeModel.findByIdAndUpdate(storeId, {
      averageRating: average,
      reviewCount: count,
    });
  }

  // A review is a "Verified Purchase" if the reviewer has a non-deleted order
  // containing this product (and variant, if given) with an item that was
  // actually delivered/completed — not just placed.
  // Checked in application code rather than a single Mongo query — sellerOrders
  // and items are both arrays, so a flat multi-field filter could match
  // productId on one item and status on a different item of the same order.
  private async checkVerifiedPurchase(
    userId: string,
    productId: string,
    productVariantId: string | null,
    orderId?: string | null,
  ) {
    const { orderModel } = this.r;

    const filter: any = { userId, isDelete: false };
    if (orderId) filter._id = orderId;

    const orders = await orderModel.find(filter).select('sellerOrders').lean();

    for (const order of orders) {
      for (const sellerOrder of (order as any).sellerOrders || []) {
        for (const item of sellerOrder.items || []) {
          if (
            item.productId === productId &&
            (!productVariantId || item.variantId === productVariantId) &&
            DELIVERED_ITEM_STATUSES.includes(item.status)
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /** Product + store averages, for a review published outside this service (the review link). */
  async recalc(productId: string | null | undefined, storeId: string | null | undefined) {
    await this.recalcProductRating(productId);
    await this.recalcStoreRating(storeId);
  }

  // ── BUYER: WRITE ──────────────────────────────────────────────────────────

  async addReview(userId: string, dto: AddReviewDto, storeId: string) {
    const {
      productId,
      productVariantId,
      orderId,
      rating,
      comment,
      isAnonymous,
      media,
    } = dto;

    const { productModel, ratingModel } = this.r;

    assertReviewMedia(media);

    const product = await productModel.findOne({
      _id: productId,
      isDelete: false,
    });
    if (!product) throw new BadRequestException('Product not found');
    if (product.storeId && product.storeId !== storeId) {
      throw new BadRequestException('Product not found');
    }

    const existing = await ratingModel.findOne({
      userId,
      productId,
      isDelete: false,
    });

    if (existing) {
      if (
        rating !== undefined ||
        media !== undefined ||
        isAnonymous !== undefined
      ) {
        throw new BadRequestException(
          'Rating, media and isAnonymous can only be set once — use edit instead',
        );
      }
      if (!comment)
        throw new BadRequestException(
          'Only comment can be added to an existing review',
        );

      await ratingModel.findByIdAndUpdate(existing._id, {
        $push: { comments: { text: comment, createdAt: new Date() } },
      });

      return {
        success: true,
        message: 'Comment added',
        data: await ratingModel.findById(existing._id).lean(),
      };
    }

    const isVerifiedPurchase = await this.checkVerifiedPurchase(
      userId,
      productId,
      productVariantId ?? null,
      orderId,
    );

    // Opt-in per store (Store.reviewModerationEnabled, default false) — every
    // store that hasn't turned this on keeps today's exact behavior (publish
    // instantly, recalc immediately below).
    let requiresModeration = false;
    if (product.storeId) {
      const store = await this.r.storeModel.findOne({ _id: product.storeId }).select('reviewModerationEnabled').lean();
      requiresModeration = !!(store as any)?.reviewModerationEnabled;
    }

    const reviewData: any = {
      userId,
      productId,
      storeId: product.storeId || null,
      productVariantId: productVariantId || null,
      orderId: orderId || null,
      rating: rating ?? null,
      media: media || [],
      isAnonymous: isAnonymous ?? false,
      isVerifiedPurchase,
      status: requiresModeration ? 'pending' : 'published',
      comments: [],
    };

    if (comment) {
      reviewData.comments.push({ text: comment, createdAt: new Date() });
    }

    const review = await ratingModel.create(reviewData);

    // A pending review's rating doesn't count toward the public average
    // until it's approved (see approveReview, which runs this same recalc).
    if (rating && !requiresModeration) {
      await this.recalcProductRating(productId);
      await this.recalcStoreRating(product.storeId);
    }

    if (isVerifiedPurchase && rating && product.storeId && !requiresModeration) {
      this.loyaltyService
        .awardReviewPoints(product.storeId, userId)
        .catch(() => {});
    }

    return {
      success: true,
      message: requiresModeration ? 'Review submitted — awaiting seller approval' : 'Review added',
      data: review,
    };
  }

  async editReview(userId: string, reviewId: string, dto: EditReviewDto, storeId: string) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    if (review.userId !== userId)
      throw new ForbiddenException('You can only edit your own review');
    if (review.storeId && review.storeId !== storeId) {
      throw new ForbiddenException('You can only edit your own review');
    }

    assertReviewMedia(dto.media);

    const update: any = {};
    if (dto.rating !== undefined) update.rating = dto.rating;
    if (dto.media !== undefined) update.media = dto.media;

    if (dto.comment !== undefined) {
      if (review.comments.length > 0) {
        update['comments.0.text'] = dto.comment;
        update['comments.0.createdAt'] = review.comments[0].createdAt;
      } else {
        update.comments = [{ text: dto.comment, createdAt: new Date() }];
      }
    }

    if (Object.keys(update).length === 0)
      throw new BadRequestException('Nothing to update');

    await ratingModel.findByIdAndUpdate(reviewId, { $set: update });

    if (dto.rating !== undefined) {
      await this.recalcProductRating(review.productId);
      await this.recalcStoreRating(review.storeId);
    }

    return {
      success: true,
      message: 'Review updated',
      data: await ratingModel.findById(reviewId).lean(),
    };
  }

  async deleteReview(userId: string, reviewId: string, storeId: string) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    if (review.userId !== userId)
      throw new ForbiddenException('You can only delete your own review');
    if (review.storeId && review.storeId !== storeId) {
      throw new ForbiddenException('You can only delete your own review');
    }

    await ratingModel.findByIdAndUpdate(reviewId, { isDelete: true });

    if (review.rating) {
      await this.recalcProductRating(review.productId);
      await this.recalcStoreRating(review.storeId);
    }

    return { success: true, message: 'Review deleted' };
  }

  async getMyReviews(userId: string, query: any, storeId: string) {
    const { ratingModel, productModel } = this.r;

    const page = parseInt(query.page) || 1;
    const limit = 10;
    const skip = (page - 1) * limit;

    const filter = { userId, storeId, isDelete: false };
    const total = await ratingModel.countDocuments(filter);
    const reviews = await ratingModel
      .find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const list = await Promise.all(
      reviews.map(async (r: any) => {
        const product = await productModel
          .findById(r.productId)
          .select('name images')
          .lean();
        return {
          reviewId: r._id,
          product: product
            ? {
                productId: product._id,
                name: (product as any).name,
                image: (product as any).images?.[0] ?? null,
              }
            : null,
          status: r.status,
          rating: r.rating,
          comments: r.comments,
          media: r.media,
          isVerifiedPurchase: r.isVerifiedPurchase,
          sellerReply: r.sellerReply || null,
          createdAt: r.createdAt,
        };
      }),
    );

    return {
      success: true,
      data: {
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
        reviews: list,
      },
    };
  }

  // ── PUBLIC / BUYER-FACING: READ ───────────────────────────────────────────

  async getProductReviews(
    productId: string,
    query: any,
    viewerId: string | null = null,
  ) {
    const { ratingModel, userModel } = this.r;

    const page = parseInt(query.page) || 1;
    const limit = parseInt(query.limit) || 10;
    const skip = (page - 1) * limit;

    // Public listing only ever shows 'published' reviews, plus the viewer's
    // own review regardless of its status (pending/rejected) — same
    // "I can always see my own thing" carve-out isAnonymous already has for
    // the viewer's own name.
    const filter: any = viewerId
      ? { productId, isDelete: false, $or: [{ status: 'published' }, { userId: viewerId }] }
      : { productId, isDelete: false, status: 'published' };
    if (query.rating) filter.rating = parseInt(query.rating);
    if (query.hasMedia === 'true') filter.media = { $exists: true, $ne: [] };
    if (query.verifiedOnly === 'true') filter.isVerifiedPurchase = true;

    const sortMap: Record<string, any> = {
      newest: { createdAt: -1 },
      oldest: { createdAt: 1 },
      highest_rating: { rating: -1, createdAt: -1 },
      lowest_rating: { rating: 1, createdAt: -1 },
      most_helpful: { createdAt: -1 }, // re-sorted in-memory below (array length isn't sortable in Mongo without a stored count)
    };
    const sort = sortMap[query.sort] ?? sortMap.newest;

    const total = await ratingModel.countDocuments(filter);
    let reviews = await ratingModel
      .find(filter)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean();
    if (query.sort === 'most_helpful') {
      reviews = reviews.sort(
        (a: any, b: any) =>
          (b.helpfulUserIds?.length ?? 0) - (a.helpfulUserIds?.length ?? 0),
      );
    }

    const allForStats = await ratingModel
      .find({ productId, isDelete: false, rating: { $ne: null }, status: 'published' })
      .select('rating')
      .lean();
    const ratingBreakdown: Record<string, number> = {
      '5': 0,
      '4': 0,
      '3': 0,
      '2': 0,
      '1': 0,
    };
    let sum = 0;
    for (const r of allForStats) {
      ratingBreakdown[String(r.rating)] =
        (ratingBreakdown[String(r.rating)] || 0) + 1;
      sum += r.rating as number;
    }
    const averageRating =
      allForStats.length > 0
        ? parseFloat((sum / allForStats.length).toFixed(2))
        : 0;

    const list = await Promise.all(
      reviews.map(async (r: any) => {
        const isOwn = !!viewerId && r.userId === viewerId;
        const user =
          r.isAnonymous && !isOwn || !r.userId
            ? null
            : await userModel.findById(r.userId).select('name').lean();
        return {
          reviewId: r._id,
          customerName: isOwn
            ? 'You'
            : r.isAnonymous
              ? 'Anonymous'
              : (user as any)?.name || r.reviewerName || 'Unknown',
          isOwn,
          status: r.status,
          rating: r.rating,
          comments: r.comments,
          media: r.media,
          isVerifiedPurchase: r.isVerifiedPurchase,
          sellerReply: r.sellerReply || null,
          helpfulCount: r.helpfulUserIds?.length ?? 0,
          helpfulByMe:
            !!viewerId && (r.helpfulUserIds ?? []).includes(viewerId),
          createdAt: r.createdAt,
        };
      }),
    );

    return {
      success: true,
      data: {
        stats: {
          averageRating,
          totalReviews: allForStats.length,
          ratingBreakdown,
        },
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
        reviews: list,
      },
    };
  }

  /** Toggle the caller's "helpful" vote on a review — idempotent, no self-vote block (own-review voting is harmless). */
  async toggleHelpful(userId: string, reviewId: string) {
    const { ratingModel } = this.r;
    const review = await this.findReviewOrThrow(reviewId);

    const alreadyVoted = (review.helpfulUserIds ?? []).includes(userId);
    await ratingModel.findByIdAndUpdate(
      reviewId,
      alreadyVoted
        ? { $pull: { helpfulUserIds: userId } }
        : { $addToSet: { helpfulUserIds: userId } },
    );

    const updated = await ratingModel
      .findById(reviewId)
      .select('helpfulUserIds')
      .lean();
    return {
      success: true,
      message: alreadyVoted ? 'Removed helpful vote' : 'Marked as helpful',
      data: {
        helpfulCount: (updated as any)?.helpfulUserIds?.length ?? 0,
        helpfulByMe: !alreadyVoted,
      },
    };
  }

  // ── SELLER / ADMIN: MANAGE ────────────────────────────────────────────────

  /**
   * Seller search over the review text, the name / contact typed on a review link, the account's name / email and the
   * product name. An anonymous review is never matched by who wrote it, so searching cannot reveal the author.
   */
  private async storeReviewSearch(storeId: string, search: string) {
    const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const rows: any[] = await this.r.ratingModel
      .find({ storeId, isDelete: false })
      .select('userId productId')
      .lean();
    const userIds = [...new Set(rows.map((r) => r.userId).filter(Boolean))];
    const productIds = [...new Set(rows.map((r) => r.productId).filter(Boolean))];
    const [users, products] = await Promise.all([
      userIds.length
        ? this.r.userModel.find({ _id: { $in: userIds }, $or: [{ name: rx }, { email: rx }] }).select('_id').lean()
        : [],
      productIds.length
        ? this.r.productModel.find({ _id: { $in: productIds }, name: rx }).select('_id').lean()
        : [],
    ]);

    const or: Record<string, unknown>[] = [
      { 'comments.text': rx },
      { reviewerName: rx, isAnonymous: { $ne: true } },
      { reviewerContact: rx, isAnonymous: { $ne: true } },
    ];
    if (users.length) or.push({ userId: { $in: users.map((u: any) => String(u._id)) }, isAnonymous: { $ne: true } });
    if (products.length) or.push({ productId: { $in: products.map((p: any) => String(p._id)) } });
    return or;
  }

  async getStoreReviews(
    sellerId: string,
    role: string,
    storeId: string,
    query: any,
  ) {
    if (!storeId) throw new BadRequestException('storeId is required');

    const { ratingModel, userModel } = this.r;
    await this.verifyStoreAccess(storeId, sellerId, role);

    const page = parseInt(query.page) || 1;
    const limit = 10;
    const skip = (page - 1) * limit;

    const filter: any = { storeId, isDelete: false };
    if (query.rating && query.rating !== 'all')
      filter.rating = parseInt(query.rating);
    if (query.productId && query.productId !== 'all')
      filter.productId = query.productId;
    if (query.status && query.status !== 'all')
      filter.status = query.status;
    // Rows written before reviews could come from a link have no kind / source: they are product-page reviews.
    if (query.kind === 'store') filter.kind = 'store';
    else if (query.kind === 'product') filter.kind = { $nin: ['store', 'service'] };
    if (query.source === 'link') filter.source = { $in: ['link', 'order_link'] };
    else if (query.source === 'product_page') filter.source = { $nin: ['link', 'order_link'] };
    if (query.showOnSite === 'yes') filter.showOnSite = true;
    if (query.verified === 'yes') filter.isVerifiedPurchase = true;
    if (query.replyStatus === 'replied') filter.sellerReply = { $ne: null };
    else if (query.replyStatus === 'unreplied') filter.sellerReply = null;
    else if (query.replyStatus === 'flagged') filter.isFlagged = true;

    const search = typeof query.q === 'string' ? query.q.trim().slice(0, 100) : '';
    if (search) filter.$or = await this.storeReviewSearch(storeId, search);

    const totalReviews = await ratingModel.countDocuments(filter);
    const totalPages = Math.ceil(totalReviews / limit);

    const reviews = await ratingModel
      .find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    // stats
    const allReviews = await ratingModel
      .find({ storeId, isDelete: false })
      .lean();

    // Powers the seller UI's "filter by product" dropdown — the distinct set
    // of products that actually have a review, not the store's full catalog
    // (a seller only ever needs to filter down to products with feedback).
    const reviewedProductIds = [...new Set(allReviews.map((r: any) => r.productId).filter(Boolean))];
    const reviewedProductDocs = reviewedProductIds.length
      ? await this.r.productModel.find({ _id: { $in: reviewedProductIds } }).select('name').lean()
      : [];
    const reviewedProducts = reviewedProductDocs
      .map((p: any) => ({ productId: String(p._id), name: p.name }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const ratingBreakdown: Record<string, number> = {
      '5': 0,
      '4': 0,
      '3': 0,
      '2': 0,
      '1': 0,
    };
    let ratingSum = 0;
    let ratingCount = 0;
    let flaggedCount = 0;
    let repliedCount = 0;
    let pendingCount = 0;
    let totalResponseMs = 0;
    let responseTimeCount = 0;

    const monthStart = storeStartOfMonth(await loadStoreClock((this as any).stores ?? (this as any).databaseService?.repositories?.storeModel, storeId));
    let reviewsThisMonth = 0;

    for (const r of allReviews) {
      if (r.status === 'pending') pendingCount++;
      if (r.rating) {
        ratingBreakdown[String(r.rating)] =
          (ratingBreakdown[String(r.rating)] || 0) + 1;
        ratingSum += r.rating;
        ratingCount++;
      }
      if (r.isFlagged) flaggedCount++;
      if (r.sellerReply) {
        repliedCount++;
        const replyCreatedAt = new Date(r.sellerReply.createdAt).getTime();
        const reviewCreatedAt = new Date(r.createdAt).getTime();
        const replyTime = replyCreatedAt - reviewCreatedAt;
        if (!isNaN(replyTime) && replyTime >= 0) {
          totalResponseMs += replyTime;
          responseTimeCount++;
        }
      }
      if (new Date(r.createdAt) >= monthStart) reviewsThisMonth++;
    }

    const averageRating =
      ratingCount > 0 ? parseFloat((ratingSum / ratingCount).toFixed(1)) : 0;
    const fiveStarRate =
      ratingCount > 0
        ? parseFloat(((ratingBreakdown['5'] / ratingCount) * 100).toFixed(1))
        : 0;
    const responseRate =
      allReviews.length > 0
        ? parseFloat(((repliedCount / allReviews.length) * 100).toFixed(1))
        : 0;
    const avgResponseHrs =
      responseTimeCount > 0
        ? parseFloat((totalResponseMs / responseTimeCount / 3600000).toFixed(1))
        : 0;

    const breakdownPercent: Record<string, string> = {};
    for (const star of ['5', '4', '3', '2', '1']) {
      breakdownPercent[star] =
        ratingCount > 0
          ? `${parseFloat(((ratingBreakdown[star] / ratingCount) * 100).toFixed(1))}%`
          : '0%';
    }

    const serviceIds = [...new Set(reviews.map((r: any) => r.serviceId).filter(Boolean))];
    const serviceDocs: any[] = serviceIds.length
      ? await this.r.bookableServiceModel.find({ _id: { $in: serviceIds }, storeId }).select('name').lean()
      : [];
    const serviceNames = new Map<string, string>(serviceDocs.map((s: any): [string, string] => [String(s._id), String(s.name ?? '')]));

    const list = await Promise.all(
      reviews.map(async (r: any) => {
        // A review that came through a link has no account: the name and contact the person typed.
        const user = r.userId
          ? await userModel.findById(r.userId).select('name email').lean()
          : null;
        return {
          reviewId: r._id,
          kind: r.kind ?? 'product',
          source: r.source ?? 'product_page',
          showOnSite: !!r.showOnSite,
          extraAnswers: r.extraAnswers ?? [],
          customer: {
            name: r.isAnonymous
              ? 'Anonymous'
              : r.userId
                ? (user as any)?.name || 'Unknown'
                : r.reviewerName || 'Unknown',
            email: r.isAnonymous
              ? null
              : r.userId
                ? (user as any)?.email || null
                : r.reviewerContact || null,
          },
          productId: r.productId,
          serviceName: r.serviceId ? serviceNames.get(String(r.serviceId)) ?? null : null,
          productVariantId: r.productVariantId || null,
          rating: r.rating,
          comments: r.comments,
          media: r.media,
          isVerifiedPurchase: r.isVerifiedPurchase,
          sellerReply: r.sellerReply || null,
          isFlagged: r.isFlagged,
          status: r.status,
          createdAt: r.createdAt,
        };
      }),
    );

    return {
      success: true,
      data: {
        stats: {
          averageRating,
          totalReviews: allReviews.length,
          ratingBreakdown: breakdownPercent,
          reviewsThisMonth,
          flaggedReviews: flaggedCount,
          pendingReviews: pendingCount,
          reviewedProducts,
          fiveStarRate: `${fiveStarRate}%`,
          responseRate: `${responseRate}%`,
          avgResponseTime: `${avgResponseHrs} hrs`,
        },
        pagination: { page, limit, totalPages, total: totalReviews },
        reviews: list,
      },
    };
  }

  async replyToReview(
    sellerId: string,
    role: string,
    reviewId: string,
    dto: SellerReplyDto,
  ) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    await this.verifyStoreAccess(review.storeId as string, sellerId, role);

    if (review.sellerReply)
      throw new BadRequestException(
        'Already replied. Use edit-reply to update.',
      );

    await ratingModel.findByIdAndUpdate(reviewId, {
      sellerReply: {
        text: dto.text,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });

    return { success: true, message: 'Reply added' };
  }

  async editReply(
    sellerId: string,
    role: string,
    reviewId: string,
    dto: SellerReplyDto,
  ) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    await this.verifyStoreAccess(review.storeId as string, sellerId, role);

    if (!review.sellerReply)
      throw new BadRequestException('No reply exists. Use reply first.');

    await ratingModel.findByIdAndUpdate(reviewId, {
      'sellerReply.text': dto.text,
      'sellerReply.updatedAt': new Date(),
    });

    return { success: true, message: 'Reply updated' };
  }

  /** Publishes a pending review — the counterpart to `addReview`'s "skip recalc while pending" branch, this is the moment its rating actually starts counting toward the public average. */
  async approveReview(sellerId: string, role: string, reviewId: string) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    await this.verifyStoreAccess(review.storeId as string, sellerId, role);

    if (review.status !== 'pending')
      throw new BadRequestException('Only a pending review can be approved');

    // Conditional, so two approvals at once give the points once.
    const approved = await ratingModel.findOneAndUpdate({ _id: reviewId, status: 'pending' }, { status: 'published' });
    if (!approved) throw new BadRequestException('Only a pending review can be approved');

    if (review.rating) {
      await this.recalcProductRating(review.productId);
      await this.recalcStoreRating(review.storeId);
    }

    if (review.isVerifiedPurchase && review.rating && review.storeId) {
      // A review sent through an order's link carries no account: the points go to the buyer of that order.
      let userId = review.userId;
      if (!userId && review.orderId) {
        const order: any = await this.r.orderModel.findById(review.orderId).select('userId').lean();
        userId = order?.userId ?? null;
      }
      if (userId) this.loyaltyService.awardReviewPoints(String(review.storeId), String(userId)).catch(() => {});
    }

    return { success: true, message: 'Review approved and published' };
  }

  /** Keeps a pending review permanently off the public listing — a soft outcome, distinct from `moderateDeleteReview` (isDelete), so a rejected review still shows in the seller's own moderation history. */
  async rejectReview(sellerId: string, role: string, reviewId: string) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    await this.verifyStoreAccess(review.storeId as string, sellerId, role);

    if (review.status !== 'pending')
      throw new BadRequestException('Only a pending review can be rejected');

    await ratingModel.findByIdAndUpdate(reviewId, { status: 'rejected' });

    return { success: true, message: 'Review rejected' };
  }

  /**
   * The seller's own switch: show this review in the "Customer reviews" section of the site.
   * Separate from approval on purpose: an approved review always counts in the rating, the seller may still keep it off the page.
   */
  async setShowOnSite(sellerId: string, role: string, reviewId: string, showOnSite: boolean) {
    const review = await this.findReviewOrThrow(reviewId);
    await this.verifyStoreAccess(review.storeId as string, sellerId, role);

    await this.r.ratingModel.findByIdAndUpdate(reviewId, { showOnSite: !!showOnSite });

    return {
      success: true,
      message: showOnSite ? 'This review can now appear on your website' : 'This review is hidden from your website',
      data: { showOnSite: !!showOnSite, status: review.status },
    };
  }

  async flagReview(sellerId: string, role: string, reviewId: string) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    await this.verifyStoreAccess(review.storeId as string, sellerId, role);

    if (review.isFlagged)
      throw new BadRequestException('Review is already flagged');

    await ratingModel.findByIdAndUpdate(reviewId, { isFlagged: true });

    return { success: true, message: 'Review flagged' };
  }

  async unflagReview(sellerId: string, role: string, reviewId: string) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    await this.verifyStoreAccess(review.storeId as string, sellerId, role);

    if (!review.isFlagged)
      throw new BadRequestException('Review is not flagged');

    await ratingModel.findByIdAndUpdate(reviewId, { isFlagged: false });

    return { success: true, message: 'Review unflagged' };
  }

  async moderateDeleteReview(sellerId: string, role: string, reviewId: string) {
    const review = await this.findReviewOrThrow(reviewId);
    await this.verifyStoreAccess(review.storeId as string, sellerId, role);

    await this.r.ratingModel.findByIdAndUpdate(reviewId, { isDelete: true });

    if (review.rating) {
      await this.recalcProductRating(review.productId);
      await this.recalcStoreRating(review.storeId);
    }

    return { success: true, message: 'Review removed' };
  }
}
