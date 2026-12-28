/* eslint-disable prettier/prettier */
import { ForbiddenException, Injectable } from '@nestjs/common';
import { DatabaseService } from '@/database/databaseservice';
import { productsInCollections } from '../checkout/coupon-targets.util';

/**
 * L5 — the till's cache of the store's automatic promotions. A delta read (`updatedSince`), tombstones for deleted/paused ones. The app applies them
 * locally (PromotionEngine) and the server re-checks on sync; a sale's promotion lines are stored as sent (price-difference rules apply).
 */
@Injectable()
export class PosPromotionsService {
  constructor(private readonly db: DatabaseService) {}
  private get r(): any { return this.db.repositories; }

  static shape(d: any) {
    const pos = d.pos ?? {};
    const kind = pos.kind && pos.kind !== 'standard' ? pos.kind : d.discountType === 'bogo' ? 'bogo' : d.discountType === 'free_shipping' ? 'free_shipping' : d.discountType;
    return {
      id: String(d._id), name: d.name, kind, // percentage | fixed | bogo | quantity_tier | bundle_price | time_window | free_shipping
      value: d.discountValue, buyQuantity: d.buyQuantity ?? null, getQuantity: d.getQuantity ?? null, getDiscountPercent: d.getDiscountPercent ?? 100,
      target: d.target, categoryIds: d.categoryIds ?? [], productIds: d.productIds ?? [], minOrderAmount: d.minOrderAmount ?? null,
      startsAt: d.startsAt ?? null, endsAt: d.endsAt ?? null, customerSegmentId: d.customerSegmentId ?? null,
      tiers: pos.tiers ?? [], bundleQty: pos.bundleQty ?? null, bundlePrice: pos.bundlePrice ?? null,
      days: pos.days ?? [], fromTime: pos.fromTime ?? null, toTime: pos.toTime ?? null, exclusive: !!pos.exclusive,
      // a time window can also wrap a percentage/fixed discount: `kind: time_window` + value + discountType
      baseType: d.discountType, updatedAt: d.updatedAt,
    };
  }

  /** The till only knows products and categories: a collection discount is sent as the products those collections hold. */
  static async expandCollections(repos: any, storeId: string, discounts: any[]): Promise<any[]> {
    if (!discounts.some((d) => d.target === 'collections')) return discounts;
    const all: string[] = (await repos.productModel.find({ storeId, isDelete: false }).select('_id').limit(5000).lean()).map((p: any) => String(p._id));
    return Promise.all(discounts.map(async (d) => (d.target === 'collections'
      ? { ...d, target: 'products', productIds: [...(await productsInCollections(repos, storeId, (d.collectionIds ?? []).map(String), all))] }
      : d)));
  }

  async sync(req: any, storeId: string, q: any) {
    if (req?.user?.posDevice && req.user.posDevice.storeId !== storeId) throw new ForbiddenException({ code: 'POS_WRONG_STORE', message: 'This device belongs to another store' });
    const since = q?.updatedSince ? new Date(String(q.updatedSince)) : null;
    const filter: any = { storeId };
    if (since && !isNaN(since.getTime())) filter.updatedAt = { $gt: since };
    const rows: any[] = await this.r.automaticDiscountModel.find(filter).sort({ updatedAt: 1 }).limit(500).lean();
    const live: any[] = []; const removed: string[] = [];
    for (const d of await PosPromotionsService.expandCollections(this.r, storeId, rows)) {
      if (d.isDelete || !d.isActive) removed.push(String(d._id));
      else if (d.discountType !== 'free_shipping') live.push(PosPromotionsService.shape(d));
    }
    const pol: any = ((await this.r.posSettingsModel.findOne({ storeId }).select('promotionPolicy').lean()) as any)?.promotionPolicy;
    const maxPct = Number(pol?.maxDiscountPercent);
    const last = rows.length ? rows[rows.length - 1].updatedAt : null;
    return { success: true, data: { items: live, removedIds: removed, cursor: last ?? q?.updatedSince ?? null, policy: { maxDiscountPercent: Number.isFinite(maxPct) && maxPct > 0 && maxPct <= 100 ? maxPct : null }, serverTime: new Date().toISOString() } };
  }
}
