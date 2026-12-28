/* eslint-disable prettier/prettier */
import { activeClause, visitorOverrides } from '../common/rollout-context';
import { diffFields } from '@/activity-log/activity-log-format.util';
import { Injectable, BadRequestException, NotFoundException, ForbiddenException } from '@nestjs/common';
import { DatabaseService } from '@/database/databaseservice';
import { ActivityLogService } from '@/activity-log/activity-log.service';
import { toCsv } from '@/analytics/utils/csv.util';
import { CreateAutomaticDiscountDto } from './dto/create-automatic-discount.dto';
import { UpdateAutomaticDiscountDto } from './dto/update-automatic-discount.dto';

@Injectable()
export class DiscountsService {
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

  private validateTargeting(dto: { target: string; categoryIds?: string[]; productIds?: string[]; collectionIds?: string[] }) {
    if (dto.target === 'collections' && (!dto.collectionIds || dto.collectionIds.length === 0)) {
      throw new BadRequestException('Select at least one collection for a collection-targeted discount');
    }
    if (dto.target === 'category' && (!dto.categoryIds || dto.categoryIds.length === 0)) {
      throw new BadRequestException('Select at least one category for a category-targeted discount');
    }
    if (dto.target === 'products' && (!dto.productIds || dto.productIds.length === 0)) {
      throw new BadRequestException('Select at least one product for a product-targeted discount');
    }
  }

  /** bogo needs buyQuantity/getQuantity; free_shipping only makes sense
   *  store-wide (shipping is a whole-checkout amount, not a per-item one —
   *  see the schema's doc comment). */
  private validateTypeSpecifics(dto: { discountType: string; target?: string; buyQuantity?: number; getQuantity?: number }) {
    if (dto.discountType === 'bogo' && (!dto.buyQuantity || !dto.getQuantity)) {
      throw new BadRequestException('buyQuantity and getQuantity are required for a Buy X Get Y discount');
    }
    if (dto.discountType === 'free_shipping' && dto.target && dto.target !== 'store') {
      throw new BadRequestException('Free shipping discounts must target the whole store');
    }
  }

  /** A discount may only reference a segment of ITS OWN store (never another store's). null/undefined = everyone. */
  private async assertSegmentBelongsToStore(storeId: string, segmentId?: string | null) {
    if (!segmentId) return;
    if (!(await this.r.customerSegmentModel.exists({ _id: segmentId, storeId }))) {
      throw new BadRequestException('Customer segment not found for this store');
    }
  }

  /** Keep only the known till-promotion keys, with sane types. */
  private cleanPos(p: Record<string, any>) {
    const kind = ['quantity_tier', 'bundle_price', 'time_window', 'standard'].includes(p.kind) ? p.kind : 'standard';
    const num = (v: any) => (Number.isFinite(Number(v)) ? Number(v) : null);
    const hhmm = (v: any) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v ?? '')) ? String(v) : null);
    return {
      kind, onlyPos: !!p.onlyPos, exclusive: !!p.exclusive,
      tiers: (Array.isArray(p.tiers) ? p.tiers : []).map((t: any) => ({ minQty: Math.max(1, Math.floor(Number(t?.minQty) || 0)), percent: Math.min(100, Math.max(0, Number(t?.percent) || 0)) })).filter((t: any) => t.minQty >= 1 && t.percent > 0),
      bundleQty: num(p.bundleQty), bundlePrice: num(p.bundlePrice),
      days: (Array.isArray(p.days) ? p.days : []).map((d: any) => Math.floor(Number(d))).filter((d: number) => d >= 0 && d <= 6),
      fromTime: hhmm(p.fromTime), toTime: hhmm(p.toTime),
    };
  }

  /** A discount may only point at collections of ITS OWN store. */
  private async assertCollectionsBelongToStore(storeId: string, ids?: string[]) {
    if (!ids?.length) return;
    const unique = [...new Set(ids)];
    if ((await this.r.collectionModel.countDocuments({ _id: { $in: unique }, storeId, isDelete: false })) !== unique.length) {
      throw new BadRequestException('Some of the selected collections are not in this store');
    }
  }

  async createDiscount(sellerId: string, storeId: string, dto: CreateAutomaticDiscountDto) {
    const store = await this.verifyStoreOwnership(storeId, sellerId);
    this.validateTargeting(dto);
    this.validateTypeSpecifics(dto);
    if (dto.discountType === 'percentage' && dto.discountValue > 100) {
      throw new BadRequestException('Percentage discount cannot exceed 100');
    }

    await this.assertSegmentBelongsToStore(storeId, dto.customerSegmentId);
    if (dto.target === 'collections') await this.assertCollectionsBelongToStore(storeId, dto.collectionIds);
    const discount = await this.r.automaticDiscountModel.create({
      storeId,
      customerSegmentId: dto.customerSegmentId ?? null,
      combinesWithCoupons: dto.combinesWithCoupons !== false,
      name: dto.name,
      discountType: dto.discountType,
      discountValue: dto.discountValue,
      buyQuantity: dto.discountType === 'bogo' ? dto.buyQuantity : null,
      getQuantity: dto.discountType === 'bogo' ? dto.getQuantity : null,
      getDiscountPercent: dto.discountType === 'bogo' ? (dto.getDiscountPercent ?? 100) : 100,
      currency: dto.discountType === 'fixed' ? (store.baseCurrency ?? 'USD') : null,
      target: dto.target,
      categoryIds: dto.target === 'category' ? dto.categoryIds : [],
      productIds: dto.target === 'products' ? dto.productIds : [],
      collectionIds: dto.target === 'collections' ? dto.collectionIds : [],
      minOrderAmount: dto.minOrderAmount ?? null,
      startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
      endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
      pos: dto.pos ? this.cleanPos(dto.pos) : null,
    });

    this.activityLogService.log({
      storeId, category: 'marketing', action: 'automatic_discount_created',
      description: `${dto.name} — ${dto.discountType === 'percentage' ? `${dto.discountValue}%` : `${store.baseCurrency ?? 'USD'} ${dto.discountValue}`} off (${dto.target})`,
      actorId: sellerId, actorRole: 'seller', targetId: String(discount._id), targetType: 'automatic_discount',
    });

    return { success: true, message: 'Discount created', data: discount };
  }

  async listDiscounts(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const discounts = await this.r.automaticDiscountModel.find({ storeId, isDelete: false }).sort({ createdAt: -1 }).lean();
    return { success: true, message: 'Discounts', data: discounts };
  }

  /** Real "Export discounts" — the Tier-2 audit's disclosed gap (CRUD was
   *  already real, no CSV route existed at all, unlike every other module
   *  in this app). Same hand-rolled `toCsv` convention as products/customers/
   *  gift-cards export. */
  async exportDiscountsCsv(sellerId: string, storeId: string): Promise<string> {
    await this.verifyStoreOwnership(storeId, sellerId);
    const discounts = await this.r.automaticDiscountModel.find({ storeId, isDelete: false }).sort({ createdAt: -1 }).lean();

    const headers = [
      'Name', 'Type', 'Value', 'Target', 'Categories', 'Products', 'Collections',
      'Min Order Amount', 'Starts At', 'Ends At', 'Active', 'Created At',
    ];
    const rows = discounts.map((d: any) => [
      d.name,
      d.discountType,
      d.discountType === 'percentage' ? `${d.discountValue}%`
        : d.discountType === 'fixed' ? `${d.currency ?? ''} ${d.discountValue}`
        : d.discountType === 'bogo' ? `Buy ${d.buyQuantity ?? '-'} Get ${d.getQuantity ?? '-'} at ${d.getDiscountPercent}% off`
        : 'Free shipping',
      d.target,
      (d.categoryIds ?? []).join('; '),
      (d.productIds ?? []).join('; '),
      (d.collectionIds ?? []).join('; '),
      d.minOrderAmount ?? '',
      d.startsAt ? new Date(d.startsAt).toISOString() : '',
      d.endsAt ? new Date(d.endsAt).toISOString() : '',
      d.isActive ? 'Yes' : 'No',
      new Date(d.createdAt).toISOString(),
    ]);
    return toCsv(headers, rows);
  }

  async updateDiscount(sellerId: string, storeId: string, discountId: string, dto: UpdateAutomaticDiscountDto) {
    await this.verifyStoreOwnership(storeId, sellerId);
    if (dto.target) this.validateTargeting(dto as any);
    if (dto.discountType) this.validateTypeSpecifics(dto as any);
    if (dto.discountType === 'percentage' && dto.discountValue != null && dto.discountValue > 100) {
      throw new BadRequestException('Percentage discount cannot exceed 100');
    }

    // Only the fields UpdateAutomaticDiscountDto declares — `dto` is the raw
    // request body (this controller's DTO is type-only, never whitelisted), so
    // `{ ...dto }` let a seller `$set` arbitrary fields such as `storeId`,
    // `isDelete` or usage counters on a discount.
    const allowedFields = [
      'name', 'discountType', 'discountValue', 'buyQuantity', 'getQuantity',
      'getDiscountPercent', 'target', 'categoryIds', 'productIds', 'collectionIds',
      'minOrderAmount', 'startsAt', 'endsAt', 'isActive', 'customerSegmentId', 'combinesWithCoupons',
    ] as const;
    await this.assertSegmentBelongsToStore(storeId, dto.customerSegmentId);
    await this.assertCollectionsBelongToStore(storeId, dto.collectionIds);
    const patch: any = {};
    for (const key of allowedFields) {
      if ((dto as any)[key] !== undefined) patch[key] = (dto as any)[key];
    }
    if (dto.startsAt !== undefined) patch.startsAt = dto.startsAt ? new Date(dto.startsAt) : null;
    if (dto.endsAt !== undefined) patch.endsAt = dto.endsAt ? new Date(dto.endsAt) : null;
    if ((dto as any).pos !== undefined) patch.pos = (dto as any).pos ? this.cleanPos((dto as any).pos) : null;

    const before = await this.r.automaticDiscountModel.findOne({ _id: discountId, storeId, isDelete: false }).lean();
    const discount = await this.r.automaticDiscountModel.findOneAndUpdate(
      { _id: discountId, storeId, isDelete: false },
      { $set: patch },
      { new: true },
    );
    if (!discount) throw new NotFoundException('Discount not found');

    const changes = diffFields(before as any, patch, Object.keys(patch));
    this.activityLogService.log({
      storeId, category: 'marketing', action: 'automatic_discount_updated',
      description: `${discount.name} updated`, actorId: sellerId, actorRole: 'seller',
      targetId: discountId, targetType: 'automatic_discount',
      metadata: changes.length ? { changes } : null,
    });

    return { success: true, message: 'Discount updated', data: discount };
  }

  async deleteDiscount(sellerId: string, storeId: string, discountId: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const discount = await this.r.automaticDiscountModel.findOneAndUpdate(
      { _id: discountId, storeId, isDelete: false },
      { isDelete: true, isActive: false },
      { new: true },
    );
    if (!discount) throw new NotFoundException('Discount not found');

    this.activityLogService.log({
      storeId, category: 'marketing', action: 'automatic_discount_deleted',
      description: `${discount.name} deleted`, actorId: sellerId, actorRole: 'seller',
      targetId: discountId, targetType: 'automatic_discount',
    });

    return { success: true, message: 'Discount deleted' };
  }

  /** Of these automatic-discount ids, the ones whose seller said "a discount code may NOT be used on these items". */
  async idsNotCombinableWithCoupons(ids: string[]): Promise<Set<string>> {
    const clean = [...new Set(ids.map(String).filter(Boolean))];
    if (clean.length === 0) return new Set();
    const rows = await this.r.automaticDiscountModel.find({ _id: { $in: clean }, combinesWithCoupons: false }).select('_id').lean();
    return new Set(rows.map((r: any) => String(r._id)));
  }

  /** One query for any number of stores, mirroring
   *  MarketingService.getActiveCampaignsForStores — called once per checkout
   *  creation for every store in the cart, never per-item. */
  async getActiveDiscountsForStores(storeIds: string[]): Promise<Map<string, any[]>> {
    const map = new Map<string, any[]>();
    if (storeIds.length === 0) return map;

    const uniqueIds = [...new Set(storeIds)];
    const now = new Date();
    // An A/B test may switch a discount on or off for this browser only.
    const overrides = await Promise.all(uniqueIds.map((id) => visitorOverrides(id)));
    const active = activeClause({ discountsOn: overrides.flatMap((o) => o.discountsOn), discountsOff: overrides.flatMap((o) => o.discountsOff), catalogsOn: [], catalogsOff: [] }) as { isActive?: boolean; $and?: unknown[] };
    const discounts = await this.r.automaticDiscountModel
      .find({
        storeId: { $in: uniqueIds },
        ...(active.isActive ? { isActive: true } : {}),
        isDelete: false,
        'pos.onlyPos': { $ne: true }, // till-only promotions never reach the storefront checkout
        $and: [
          { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
          { $or: [{ endsAt: null }, { endsAt: { $gte: now } }] },
          ...((active.$and ?? []) as any[]),
        ],
      })
      .lean();

    for (const d of discounts) {
      const existing = map.get(d.storeId);
      if (existing) existing.push(d);
      else map.set(d.storeId, [d]);
    }
    return map;
  }
}
