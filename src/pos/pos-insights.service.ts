/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable } from '@nestjs/common';
import { DatabaseService } from '@/database/databaseservice';
import { PosService } from './pos.service';
import { PosAuthorizer } from './pos-authorizer.service';

export type SoldAgg = { variantId: string; productId?: string; name: string; qty: number; netMinor: number; costMinor: number; costedNetMinor: number };
export type StockVariant = { id: string; productId: string; sku: string; name?: string; stock: number; reorderPoint: number | null; costPriceMinor: number | null; priceMinor?: number | null; createdAt?: Date };

export const LEAD_DAYS = 7; // supplier lead time assumed for reorder maths
export const COVER_DAYS = 14; // order enough to cover this many days after the lead time
export const MARGIN_ALERT_PERCENT = 10;

/**
 * L11 — pure insight maths over one window of sales and the current stock, so it can be tested without a database.
 * Cost-bearing keys (`marginPercent`, `unitCostMinor`, `estimatedCostMinor`) are all in the cost-visibility registry: the interceptor strips them for
 * a manager when the owner hides costs, and `marginAlerts` is then empty-of-meaning but harmless (it is also withheld by the service).
 */
export function computeInsights(sold: SoldAgg[], variants: StockVariant[], days: number, now = new Date()) {
  const soldBy = new Map(sold.map((s) => [s.variantId, s]));
  const velocity = (id: string) => (soldBy.get(id)?.qty ?? 0) / days; // units per day

  const bestSellers = [...sold].sort((a, b) => b.qty - a.qty).slice(0, 10).map((s) => ({ variantId: s.variantId, productId: s.productId ?? null, name: s.name, qty: s.qty, netMinor: s.netMinor }));

  const reorder = variants.filter((v) => v.stock >= 0).map((v) => {
    const perDay = velocity(v.id);
    const belowPoint = v.reorderPoint != null && v.stock <= v.reorderPoint;
    const cover = perDay > 0 ? v.stock / perDay : null;
    const need = perDay > 0 ? Math.ceil(perDay * (LEAD_DAYS + COVER_DAYS) - v.stock) : (belowPoint ? Math.max(1, (v.reorderPoint ?? 0) * 2 - v.stock) : 0);
    return { v, perDay, belowPoint, cover, need };
  }).filter((x) => x.need > 0 && (x.belowPoint || (x.cover != null && x.cover < LEAD_DAYS)))
    .sort((a, b) => (a.cover ?? 0) - (b.cover ?? 0))
    .slice(0, 50)
    .map((x) => ({ variantId: x.v.id, productId: x.v.productId, sku: x.v.sku, name: x.v.name ?? x.v.sku, stock: x.v.stock, reorderPoint: x.v.reorderPoint, perDay: Math.round(x.perDay * 100) / 100, daysOfCover: x.cover == null ? null : Math.round(x.cover * 10) / 10, suggestedQty: x.need, unitCostMinor: x.v.costPriceMinor, estimatedCostMinor: x.v.costPriceMinor == null ? null : x.v.costPriceMinor * x.need }));

  const inStock = variants.filter((v) => v.stock > 0);
  const slowMovers = inStock.filter((v) => { const s = soldBy.get(v.id); return s && s.qty > 0 && v.stock / (s.qty / days) > 90; })
    .map((v) => ({ variantId: v.id, name: v.name ?? v.sku, stock: v.stock, soldInWindow: soldBy.get(v.id)!.qty, daysOfCover: Math.round((v.stock / (soldBy.get(v.id)!.qty / days)) * 10) / 10 }))
    .sort((a, b) => b.daysOfCover - a.daysOfCover).slice(0, 30);
  const cutoff = now.getTime() - days * 86_400_000;
  const deadStock = inStock.filter((v) => !soldBy.has(v.id) && (!v.createdAt || new Date(v.createdAt).getTime() < cutoff))
    .map((v) => ({ variantId: v.id, name: v.name ?? v.sku, stock: v.stock, stockCostMinor: v.costPriceMinor == null ? null : v.costPriceMinor * v.stock }))
    .sort((a, b) => b.stock - a.stock).slice(0, 30);

  const marginAlerts = sold.filter((s) => s.costedNetMinor > 0 && s.netMinor > 0).map((s) => ({ s, pct: ((s.costedNetMinor - s.costMinor) / s.costedNetMinor) * 100 }))
    .filter((x) => x.pct < MARGIN_ALERT_PERCENT).sort((a, b) => a.pct - b.pct).slice(0, 20)
    .map((x) => ({ variantId: x.s.variantId, name: x.s.name, qty: x.s.qty, marginPercent: Math.round(x.pct * 10) / 10, belowCost: x.pct < 0 }));

  return { bestSellers, reorder, slowMovers, deadStock, marginAlerts };
}

/** The owner's end-of-day text (used by the daily summary card and, later, the WhatsApp / e-mail send). */
export function dailySummaryText(storeName: string, d: { salesCount: number; netMinor: number; yesterdayNetMinor: number; top: string | null; lowStock: number }, fmt: (m: number) => string): string {
  const delta = d.yesterdayNetMinor > 0 ? Math.round(((d.netMinor - d.yesterdayNetMinor) / d.yesterdayNetMinor) * 100) : null;
  return [`${storeName} — today: ${d.salesCount} sale${d.salesCount === 1 ? '' : 's'}, ${fmt(d.netMinor)}${delta == null ? '' : ` (${delta >= 0 ? '+' : ''}${delta}% vs yesterday)`}.`, d.top ? `Best seller: ${d.top}.` : '', d.lowStock ? `${d.lowStock} item${d.lowStock === 1 ? '' : 's'} to reorder.` : ''].filter(Boolean).join(' ');
}

@Injectable()
export class PosInsightsService {
  constructor(private readonly db: DatabaseService, private readonly pos: PosService, private readonly auth: PosAuthorizer) {}
  private get r(): any { return this.db.repositories; }

  private async gate(req: any, storeId: string, employee?: string) {
    if (req?.user?.posDevice && req.user.posDevice.storeId !== storeId) throw new BadRequestException({ code: 'POS_WRONG_STORE', message: 'This device belongs to another store' });
    return this.auth.authorize(req, { storeId, action: 'reports.view', employeeToken: employee });
  }

  private async sold(storeId: string, since: Date): Promise<SoldAgg[]> {
    const rows: any[] = await this.r.saleModel.aggregate([
      { $match: { storeId, createdAt: { $gte: since }, status: { $in: ['completed', 'partially_refunded'] } } },
      { $project: { items: 1 } }, { $unwind: '$items' },
      { $match: { 'items.variantId': { $ne: null } } },
      { $group: {
        _id: '$items.variantId', productId: { $first: '$items.productId' }, name: { $first: '$items.name' }, qty: { $sum: '$items.qty' },
        netMinor: { $sum: { $ifNull: ['$items.netMinor', { $ifNull: ['$items.lineTotalMinor', 0] }] } },
        costMinor: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$items.unitCostMinor', null] }, null] }, { $multiply: ['$items.qty', '$items.unitCostMinor'] }, 0] } },
        costedNetMinor: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$items.unitCostMinor', null] }, null] }, { $ifNull: ['$items.netMinor', { $ifNull: ['$items.lineTotalMinor', 0] }] }, 0] } },
      } },
    ]).allowDiskUse(true);
    return rows.map((x) => ({ variantId: String(x._id), productId: x.productId ? String(x.productId) : undefined, name: x.name ?? '', qty: x.qty, netMinor: x.netMinor, costMinor: x.costMinor, costedNetMinor: x.costedNetMinor }));
  }

  private async stock(storeId: string): Promise<StockVariant[]> {
    const rows: any[] = await this.r.productVariantModel.find({ storeId, isDelete: false, status: 'active', unlimitedStock: { $ne: true } }).select('productId sku stock reorderPoint costPriceMinor price createdAt options').limit(5000).lean();
    return rows.map((v) => ({ id: String(v._id), productId: String(v.productId), sku: v.sku, stock: v.stock ?? 0, reorderPoint: v.reorderPoint ?? null, costPriceMinor: v.costPriceMinor ?? null, createdAt: v.createdAt }));
  }

  /** Insights for the last `days` (7–90, default 30). Margin alerts are withheld when the owner hides costs and the caller is not the owner. */
  async insights(req: any, storeId: string, q: any, employee?: string) {
    const a: any = await this.gate(req, storeId, employee);
    const days = Math.min(90, Math.max(7, parseInt(q?.days) || 30));
    const [sold, variants, ps]: any[] = await Promise.all([this.sold(storeId, new Date(Date.now() - days * 86_400_000)), this.stock(storeId), this.r.posSettingsModel.findOne({ storeId }).select('securityPrefs').lean()]);
    const names = new Map(sold.map((s: SoldAgg) => [s.variantId, s.name]));
    for (const v of variants) v.name = names.get(v.id) as string | undefined;
    const out = computeInsights(sold, variants, days);
    const hide = a?.role !== 'owner' && ps?.securityPrefs?.hideCostsFromManagers === true;
    return { success: true, data: { days, ...out, marginAlerts: hide ? [] : out.marginAlerts, costsHidden: hide } };
  }

  /** Today vs yesterday for the home card / end-of-day message (store time zone). */
  async summary(req: any, storeId: string, employee?: string) {
    await this.gate(req, storeId, employee);
    const tz = await this.pos.storeTz(storeId);
    const store: any = await this.r.storeModel.findOne({ _id: storeId }).select('name baseCurrency').lean();
    const start = this.startOfDay(tz, 0), prev = this.startOfDay(tz, -1);
    const [today, yest, ins]: any[] = await Promise.all([this.totals(storeId, start, new Date()), this.totals(storeId, prev, start), this.insights(req, storeId, { days: 30 }, employee)]);
    const top = ins.data.bestSellers[0]?.name ?? null;
    const data = { storeName: store?.name ?? '', salesCount: today.count, netMinor: today.net, yesterdayNetMinor: yest.net, top, lowStock: ins.data.reorder.length };
    return { success: true, data: { ...data, text: dailySummaryText(data.storeName, data, (m) => `${store?.baseCurrency ?? ''} ${(m / 100).toFixed(2)}`.trim()) } };
  }

  private startOfDay(tz: string, offsetDays: number): Date {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now); // YYYY-MM-DD in the store's zone
    const guess = new Date(`${parts}T00:00:00Z`);
    const offset = new Date(now.toLocaleString('en-US', { timeZone: 'UTC' })).getTime() - new Date(now.toLocaleString('en-US', { timeZone: tz })).getTime();
    return new Date(guess.getTime() + offset + offsetDays * 86_400_000);
  }

  private async totals(storeId: string, from: Date, to: Date) {
    const rows: any[] = await this.r.saleModel.aggregate([{ $match: { storeId, createdAt: { $gte: from, $lt: to }, status: { $in: ['completed', 'partially_refunded'] } } }, { $group: { _id: null, count: { $sum: 1 }, net: { $sum: { $ifNull: ['$totalMinor', 0] } } } }]);
    return { count: rows[0]?.count ?? 0, net: rows[0]?.net ?? 0 };
  }
}
