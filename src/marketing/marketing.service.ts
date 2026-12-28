/* eslint-disable prettier/prettier */
import { formatStoreDate, loadStoreClock } from '../common/store-timezone.util';
import { diffFields } from '@/activity-log/activity-log-format.util';
import { Injectable, BadRequestException, NotFoundException, ForbiddenException, ConflictException } from '@nestjs/common';
import { DatabaseService } from '@/database/databaseservice';
import { ActivityLogService } from '@/activity-log/activity-log.service';
import { CreateCouponDto } from './dto/create-coupon.dto';
import { UpdateCouponDto } from './dto/update-coupon.dto';
import { importCouponsCsv } from './coupons-bulk-import';

@Injectable()
export class MarketingService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly activityLogService: ActivityLogService,
  ) {}

  private get r() {
    return this.databaseService.repositories;
  }

  private async verifyStoreOwnership(storeId: string, sellerId: string) {
    const store = await this.r.storeModel.findOne({ _id: storeId, sellerId, isDelete: false });
    if (!store) throw new ForbiddenException('Store not found or unauthorized');
    return store;
  }

  /** The rules each code type needs (Shopify), checked on the final merged coupon. Returns the cleaned fields. */
  private async checkCouponRules(storeId: string, c: any) {
    const type = c.discountType;
    const appliesTo = type === 'free_shipping' ? 'order' : (c.appliesTo ?? 'order');
    const ids = (kind: string, productIds?: string[], collectionIds?: string[]) => ({
      productIds: kind === 'products' ? [...new Set<string>(productIds ?? [])] : [],
      collectionIds: kind === 'collections' ? [...new Set<string>(collectionIds ?? [])] : [],
    });
    const assertOwn = async (set: { productIds: string[]; collectionIds: string[] }, what: string) => {
      if (set.productIds.length) {
        const n = await this.r.productModel.countDocuments({ _id: { $in: set.productIds }, storeId, isDelete: false });
        if (n !== set.productIds.length) throw new BadRequestException(`Some of the ${what} products are not in this store`);
      }
      if (set.collectionIds.length) {
        const n = await this.r.collectionModel.countDocuments({ _id: { $in: set.collectionIds }, storeId, isDelete: false });
        if (n !== set.collectionIds.length) throw new BadRequestException(`Some of the ${what} collections are not in this store`);
      }
    };

    const target = ids(appliesTo, c.productIds, c.collectionIds);
    if (appliesTo !== 'order' && !target.productIds.length && !target.collectionIds.length) {
      throw new BadRequestException(`Choose at least one ${appliesTo === 'products' ? 'product' : 'collection'}`);
    }
    await assertOwn(target, 'selected');

    const bogo = type === 'bogo';
    const getAppliesTo = c.getAppliesTo ?? 'products';
    const get = bogo ? ids(getAppliesTo, c.getProductIds, c.getCollectionIds) : { productIds: [], collectionIds: [] };
    if (bogo) {
      if (appliesTo === 'order') throw new BadRequestException('Choose which products or collections the customer must buy');
      if (!c.buyQuantity || !c.getQuantity) throw new BadRequestException('Enter the quantity to buy and the quantity to get');
      if (!get.productIds.length && !get.collectionIds.length) throw new BadRequestException('Choose what the customer gets');
      await assertOwn(get, 'free');
    }
    if (type === 'percentage' && c.discountValue > 100) throw new BadRequestException('Percentage discount cannot exceed 100');
    const valueless = bogo || type === 'free_shipping';

    return {
      discountValue: valueless ? 0 : c.discountValue,
      appliesTo,
      productIds: target.productIds,
      collectionIds: target.collectionIds,
      oncePerOrder: type === 'fixed' && appliesTo !== 'order' && c.oncePerOrder === true,
      buyQuantity: bogo ? c.buyQuantity : null,
      getQuantity: bogo ? c.getQuantity : null,
      getDiscountPercent: bogo ? (c.getDiscountPercent ?? 100) : 100,
      getAppliesTo,
      getProductIds: get.productIds,
      getCollectionIds: get.collectionIds,
      maxUsesPerOrder: bogo ? (c.maxUsesPerOrder ?? null) : null,
      shippingCountries: type === 'free_shipping' ? [...new Set<string>(c.shippingCountries ?? [])] : [],
      maxShippingRate: type === 'free_shipping' ? (c.maxShippingRate ?? null) : null,
      // Buy X get Y has no minimum purchase of its own (the "buy" rule is the requirement).
      ...(bogo ? { minOrderAmount: null, minQuantity: null } : {}),
      // The till only understands a plain amount or percentage off the whole sale.
      ...(valueless || appliesTo !== 'order' ? { posEnabled: false } : {}),
    };
  }

  async createCoupon(sellerId: string, storeId: string, dto: CreateCouponDto, ip?: string, userAgent?: string) {
    const store = await this.verifyStoreOwnership(storeId, sellerId);

    const code = dto.code.trim().toUpperCase();
    const existing = await this.r.couponModel.findOne({ storeId, code, isDelete: false });
    if (existing) throw new ConflictException(`Coupon code "${code}" already exists for this store`);

    const rules = await this.checkCouponRules(storeId, dto);

    if (dto.customerSegmentId && !(await this.r.customerSegmentModel.exists({ _id: dto.customerSegmentId, storeId }))) {
      throw new BadRequestException('Customer segment not found for this store');
    }
    const coupon = await this.r.couponModel.create({
      storeId,
      sellerId,
      code,
      discountType: dto.discountType,
      // Amounts the seller types (fixed value, minimum purchase, delivery limit) are in the store's own currency.
      currency: store.baseCurrency ?? 'USD',
      minOrderAmount: dto.minOrderAmount ?? null,
      usageLimit: dto.usageLimit ?? null,
      minQuantity: dto.minQuantity ?? null,
      oncePerCustomer: dto.oncePerCustomer === true,
      combinesWithAutomatic: dto.combinesWithAutomatic !== false,
      combinesWithProduct: dto.combinesWithProduct === true,
      combinesWithOrder: dto.combinesWithOrder === true,
      combinesWithShipping: dto.combinesWithShipping === true,
      posEnabled: dto.posEnabled === true,
      customerSegmentId: dto.customerSegmentId ?? null,
      startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
      expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
      ...rules,
    });

    const discountLabel = dto.discountType === 'percentage' ? `${dto.discountValue}% off`
      : dto.discountType === 'bogo' ? `buy ${rules.buyQuantity} get ${rules.getQuantity}`
      : dto.discountType === 'free_shipping' ? 'free shipping'
      : `${dto.discountValue} off`;
    const expiryLabel = coupon.expiresAt ? ` — expires ${formatStoreDate(coupon.expiresAt, await loadStoreClock(this.r.storeModel, storeId))}` : '';

    this.activityLogService.log({
      storeId,
      category: 'marketing',
      action: 'coupon_created',
      description: `${code} — ${discountLabel}${expiryLabel}`,
      actorId: sellerId,
      actorRole: 'seller',
      targetId: String(coupon._id),
      targetType: 'coupon',
      ip,
      userAgent,
    });

    return { success: true, message: 'Coupon created', data: coupon };
  }

  /** Bulk CSV import — every row goes through createCoupon (same rules + activity log). */
  async importCouponsCsv(sellerId: string, storeId: string, text: string, ip?: string, userAgent?: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    return importCouponsCsv({ couponModel: this.r.couponModel, marketingService: this }, sellerId, storeId, text, ip, userAgent);
  }

  async getCoupons(sellerId: string, storeId: string, query: any) {
    await this.verifyStoreOwnership(storeId, sellerId);

    const page = parseInt(query.page) || 1;
    const limit = Math.min(100, Math.max(1, parseInt(query.limit) || 20));
    const skip = (page - 1) * limit;

    const filter: any = { storeId, isDelete: false };
    if (query.isActive !== undefined) filter.isActive = query.isActive === 'true';
    const search = typeof query.search === 'string' ? query.search.trim().slice(0, 60) : '';
    if (search) filter.code = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };

    const total = await this.r.couponModel.countDocuments(filter);
    const coupons = await this.r.couponModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean();

    return { success: true, data: { pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }, coupons } };
  }

  async updateCoupon(sellerId: string, storeId: string, couponId: string, dto: UpdateCouponDto, ip?: string, userAgent?: string) {
    const store = await this.verifyStoreOwnership(storeId, sellerId);

    const coupon = await this.r.couponModel.findOne({ _id: couponId, storeId, isDelete: false });
    if (!coupon) throw new NotFoundException('Coupon not found');

    const update: any = {};
    if (dto.code !== undefined) {
      const code = dto.code.trim().toUpperCase();
      if (code !== coupon.code) {
        const clash = await this.r.couponModel.findOne({ storeId, code, isDelete: false, _id: { $ne: couponId } });
        if (clash) throw new ConflictException(`Coupon code "${code}" already exists for this store`);
      }
      update.code = code;
    }
    if (dto.discountType !== undefined) update.discountType = dto.discountType;
    if (dto.discountValue !== undefined) update.discountValue = dto.discountValue;
    if (dto.minOrderAmount !== undefined) update.minOrderAmount = dto.minOrderAmount;
    if (dto.usageLimit !== undefined) update.usageLimit = dto.usageLimit;
    if (dto.minQuantity !== undefined) update.minQuantity = dto.minQuantity;
    if (dto.oncePerCustomer !== undefined) update.oncePerCustomer = dto.oncePerCustomer;
    if (dto.combinesWithAutomatic !== undefined) update.combinesWithAutomatic = dto.combinesWithAutomatic;
    if (dto.posEnabled !== undefined) update.posEnabled = dto.posEnabled;
    for (const key of ['combinesWithProduct', 'combinesWithOrder', 'combinesWithShipping'] as const) {
      if (dto[key] !== undefined) update[key] = dto[key];
    }
    if (dto.customerSegmentId !== undefined) {
      if (dto.customerSegmentId && !(await this.r.customerSegmentModel.exists({ _id: dto.customerSegmentId, storeId }))) {
        throw new BadRequestException('Customer segment not found for this store');
      }
      update.customerSegmentId = dto.customerSegmentId || null;
    }
    if (dto.startsAt !== undefined) update.startsAt = dto.startsAt ? new Date(dto.startsAt) : null;
    if (dto.expiresAt !== undefined) update.expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
    for (const key of ['appliesTo', 'productIds', 'collectionIds', 'oncePerOrder', 'buyQuantity', 'getQuantity', 'getDiscountPercent', 'getAppliesTo', 'getProductIds', 'getCollectionIds', 'maxUsesPerOrder', 'shippingCountries', 'maxShippingRate'] as const) {
      if (dto[key] !== undefined) update[key] = dto[key];
    }
    // Switching a code on or off must not fail because a product it covers was deleted since.
    if (Object.keys(update).length > 0) {
      const merged = { ...(coupon.toObject() as any), ...update };
      Object.assign(update, await this.checkCouponRules(storeId, merged));
    }
    if (dto.discountValue !== undefined || dto.minOrderAmount !== undefined || dto.maxShippingRate !== undefined) {
      update.currency = store.baseCurrency ?? 'USD';
    }
    if (dto.isActive !== undefined) update.isActive = dto.isActive;

    // The seller changed a rule (dates, limit, requirements...): the old "buyers refused" warning no longer applies.
    const rulesChanged = Object.keys(update).some((k) => k !== 'isActive');
    const dbUpdate = rulesChanged ? { ...update, failedAttempts: 0, lastFailedAt: null, lastFailReason: null } : update;
    const updated = await this.r.couponModel.findByIdAndUpdate(couponId, dbUpdate, { new: true });

    this.activityLogService.log({
      storeId,
      category: 'marketing',
      action: dto.isActive === false ? 'coupon_deactivated' : 'coupon_updated',
      description: `${(updated as any).code} updated`,
      actorId: sellerId,
      actorRole: 'seller',
      targetId: couponId,
      targetType: 'coupon',
      ip,
      userAgent,
      metadata: (() => { const changes = diffFields(coupon.toObject(), update, Object.keys(update)); return changes.length ? { changes } : null; })(),
    });

    return { success: true, message: 'Coupon updated', data: updated };
  }

  async deleteCoupon(sellerId: string, storeId: string, couponId: string, ip?: string, userAgent?: string) {
    await this.verifyStoreOwnership(storeId, sellerId);

    const coupon = await this.r.couponModel.findOne({ _id: couponId, storeId, isDelete: false });
    if (!coupon) throw new NotFoundException('Coupon not found');

    await this.r.couponModel.findByIdAndUpdate(couponId, { isDelete: true, isActive: false });

    this.activityLogService.log({
      storeId,
      category: 'marketing',
      action: 'coupon_deleted',
      description: `${coupon.code} deleted`,
      actorId: sellerId,
      actorRole: 'seller',
      targetId: couponId,
      targetType: 'coupon',
      ip,
      userAgent,
    });

    return { success: true, message: 'Coupon deleted' };
  }
}
