/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { EmailService } from '@/otp/services/email.service';
import { JobLeaseService, BUSY } from '../common/job-lease/job-lease.service';
import { resolveStoreTimeZone } from '../common/store-timezone.util';
import { escapeEmailText, solvexoEmail } from '../notifications/templates/notification-email.template';
import { DatabaseService } from '@/database/databaseservice';
import { PosService } from './pos.service';
import { PosAuthorizer } from './pos-authorizer.service';

export type SoldAgg = { variantId: string; productId?: string; name: string; qty: number; unit?: 'kg'; netMinor: number; costMinor: number; costedNetMinor: number };
export type StockVariant = { id: string; productId: string; sku: string; name?: string; unit?: 'kg'; stock: number; reorderPoint: number | null; costPriceMinor: number | null; priceMinor?: number | null; createdAt?: Date };

/** Weighed quantities are decimal kg: keep 3 decimals so sums don't drift (0.1 + 0.2). */
const q3 = (n: number) => Math.round(Number(n || 0) * 1000) / 1000;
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

  const bestSellers = [...sold].sort((a, b) => b.qty - a.qty).slice(0, 10).map((s) => ({ variantId: s.variantId, productId: s.productId ?? null, name: s.name, qty: s.qty, ...(s.unit ? { unit: s.unit } : {}), netMinor: s.netMinor }));

  const reorder = variants.filter((v) => v.stock >= 0).map((v) => {
    const perDay = velocity(v.id);
    const belowPoint = v.reorderPoint != null && v.stock <= v.reorderPoint;
    const cover = perDay > 0 ? v.stock / perDay : null;
    const byVelocity = perDay > 0 ? Math.ceil(perDay * (LEAD_DAYS + COVER_DAYS) - v.stock) : 0;
    // at / below its reorder point an item is ALWAYS suggested (back up to twice the point, at least 1), even when its sales leave plenty of cover
    const need = belowPoint ? Math.max(1, byVelocity, (v.reorderPoint ?? 0) * 2 - v.stock) : byVelocity;
    return { v, perDay, belowPoint, cover, need };
  }).filter((x) => x.need > 0 && (x.belowPoint || (x.cover != null && x.cover < LEAD_DAYS)))
    .sort((a, b) => (a.cover ?? 0) - (b.cover ?? 0))
    .slice(0, 50)
    .map((x) => ({ variantId: x.v.id, productId: x.v.productId, sku: x.v.sku, name: x.v.name ?? x.v.sku, ...(x.v.unit ? { unit: x.v.unit } : {}), stock: x.v.stock, reorderPoint: x.v.reorderPoint, perDay: Math.round(x.perDay * 100) / 100, daysOfCover: x.cover == null ? null : Math.round(x.cover * 10) / 10, suggestedQty: x.need, unitCostMinor: x.v.costPriceMinor, estimatedCostMinor: x.v.costPriceMinor == null ? null : x.v.costPriceMinor * x.need }));

  const inStock = variants.filter((v) => v.stock > 0);
  const slowMovers = inStock.filter((v) => { const s = soldBy.get(v.id); return s && s.qty > 0 && v.stock / (s.qty / days) > 90; })
    .map((v) => ({ variantId: v.id, name: v.name ?? v.sku, ...(v.unit ? { unit: v.unit } : {}), stock: v.stock, soldInWindow: soldBy.get(v.id)!.qty, daysOfCover: Math.round((v.stock / (soldBy.get(v.id)!.qty / days)) * 10) / 10 }))
    .sort((a, b) => b.daysOfCover - a.daysOfCover).slice(0, 30);
  const cutoff = now.getTime() - days * 86_400_000;
  const deadStock = inStock.filter((v) => !soldBy.has(v.id) && (!v.createdAt || new Date(v.createdAt).getTime() < cutoff))
    .map((v) => ({ variantId: v.id, name: v.name ?? v.sku, ...(v.unit ? { unit: v.unit } : {}), stock: v.stock, stockCostMinor: v.costPriceMinor == null ? null : v.costPriceMinor * v.stock }))
    .sort((a, b) => b.stock - a.stock).slice(0, 30);

  const marginAlerts = sold.filter((s) => s.costedNetMinor > 0 && s.netMinor > 0).map((s) => ({ s, pct: ((s.costedNetMinor - s.costMinor) / s.costedNetMinor) * 100 }))
    .filter((x) => x.pct < MARGIN_ALERT_PERCENT).sort((a, b) => a.pct - b.pct).slice(0, 20)
    .map((x) => ({ variantId: x.s.variantId, name: x.s.name, qty: x.s.qty, ...(x.s.unit ? { unit: x.s.unit } : {}), marginPercent: Math.round(x.pct * 10) / 10, belowCost: x.pct < 0 }));

  // FIX-10 / item 7: WHY the list may be empty — an item is suggested only when it is at/below its reorder point, or its recent sales leave under `leadDays` of cover.
  const reorderInfo = { leadDays: LEAD_DAYS, coverDays: COVER_DAYS, considered: variants.length, withReorderPoint: variants.filter((v) => v.reorderPoint != null).length, selling: variants.filter((v) => velocity(v.id) > 0).length };
  return { bestSellers, reorder, reorderInfo, slowMovers, deadStock, marginAlerts };
}

/** The owner's end-of-day text (used by the daily summary card and, later, the WhatsApp / e-mail send). */
export function dailySummaryText(storeName: string, d: { salesCount: number; netMinor: number; yesterdayNetMinor: number; top: string | null; lowStock: number }, fmt: (m: number) => string): string {
  const delta = d.yesterdayNetMinor > 0 ? Math.round(((d.netMinor - d.yesterdayNetMinor) / d.yesterdayNetMinor) * 100) : null;
  return [`${storeName} — today: ${d.salesCount} sale${d.salesCount === 1 ? '' : 's'}, ${fmt(d.netMinor)}${delta == null ? '' : ` (${delta >= 0 ? '+' : ''}${delta}% vs yesterday)`}.`, d.top ? `Best seller: ${d.top}.` : '', d.lowStock ? `${d.lowStock} item${d.lowStock === 1 ? '' : 's'} to reorder.` : ''].filter(Boolean).join(' ');
}

@Injectable()
export class PosInsightsService {
  private readonly logger = new Logger(PosInsightsService.name);
  constructor(private readonly db: DatabaseService, private readonly pos: PosService, private readonly auth: PosAuthorizer, private readonly email: EmailService, private readonly leases: JobLeaseService) {}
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
        _id: '$items.variantId', productId: { $first: '$items.productId' }, name: { $first: '$items.name' }, qty: { $sum: '$items.qty' }, weighed: { $max: { $cond: [{ $eq: ['$items.soldBy', 'weight'] }, 1, 0] } },
        netMinor: { $sum: { $ifNull: ['$items.netMinor', { $ifNull: ['$items.lineTotalMinor', 0] }] } },
        costMinor: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$items.unitCostMinor', null] }, null] }, { $multiply: ['$items.qty', '$items.unitCostMinor'] }, 0] } },
        costedNetMinor: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$items.unitCostMinor', null] }, null] }, { $ifNull: ['$items.netMinor', { $ifNull: ['$items.lineTotalMinor', 0] }] }, 0] } },
      } },
    ]).allowDiskUse(true);
    return rows.map((x) => ({ variantId: String(x._id), productId: x.productId ? String(x.productId) : undefined, name: x.name ?? '', qty: q3(x.qty), ...(x.weighed === 1 || !Number.isInteger(x.qty) ? { unit: 'kg' as const } : {}), netMinor: x.netMinor, costMinor: x.costMinor, costedNetMinor: x.costedNetMinor }));
  }

  private async stock(storeId: string): Promise<StockVariant[]> {
    const rows: any[] = await this.r.productVariantModel.find({ storeId, isDelete: false, status: 'active', unlimitedStock: { $ne: true } }).select('productId sku stock soldByWeight reorderPoint costPriceMinor price createdAt options').limit(5000).lean();
    return rows.map((v) => ({ id: String(v._id), productId: String(v.productId), sku: v.sku, ...(v.soldByWeight ? { unit: 'kg' as const } : {}), stock: q3(v.stock ?? 0), reorderPoint: v.reorderPoint ?? null, costPriceMinor: v.costPriceMinor ?? null, createdAt: v.createdAt }));
  }

  /** Insights for the last `days` (7–90, default 30). Margin alerts are withheld when the owner hides costs and the caller is not the owner. */
  async insights(req: any, storeId: string, q: any, employee?: string) {
    const a: any = await this.gate(req, storeId, employee);
    return this.insightsCore(storeId, q, a?.role === 'owner');
  }

  private async insightsCore(storeId: string, q: any, isOwner: boolean) {
    const days = Math.min(90, Math.max(7, parseInt(q?.days) || 30));
    const [sold, variants, ps]: any[] = await Promise.all([this.sold(storeId, new Date(Date.now() - days * 86_400_000)), this.stock(storeId), this.r.posSettingsModel.findOne({ storeId }).select('securityPrefs').lean()]);
    const names = new Map(sold.map((s: SoldAgg) => [s.variantId, s.name]));
    for (const v of variants) v.name = names.get(v.id) as string | undefined;
    const out = computeInsights(sold, variants, days);
    const hide = !isOwner && ps?.securityPrefs?.hideCostsFromManagers === true;
    return { success: true, data: { days, ...out, marginAlerts: hide ? [] : out.marginAlerts, costsHidden: hide } };
  }

  /** Today vs yesterday for the home card / end-of-day message (store time zone). */
  async summary(req: any, storeId: string, employee?: string) {
    await this.gate(req, storeId, employee);
    return this.summaryCore(storeId);
  }

  private async summaryCore(storeId: string) {
    const tz = await this.pos.storeTz(storeId);
    const store: any = await this.r.storeModel.findOne({ _id: storeId }).select('name baseCurrency').lean();
    const start = this.startOfDay(tz, 0), prev = this.startOfDay(tz, -1);
    const [today, yest, ins]: any[] = await Promise.all([this.totals(storeId, start, new Date()), this.totals(storeId, prev, start), this.insightsCore(storeId, { days: 30 }, false)]);
    const top = ins.data.bestSellers[0]?.name ?? null;
    const data = { storeName: store?.name ?? '', salesCount: today.count, netMinor: today.net, yesterdayNetMinor: yest.net, top, lowStock: ins.data.reorder.length };
    return { success: true, data: { ...data, text: dailySummaryText(data.storeName, data, (m) => `${store?.baseCurrency ?? ''} ${(m / 100).toFixed(2)}`.trim()) } };
  }

  // ── End-of-day e-mail (owner opt-in; WhatsApp needs a Meta-approved template, so only e-mail for now) ──────────────────────────────────
  static cleanEmailPrefs(b: any) {
    const to = String(b?.to ?? '').trim().toLowerCase();
    const enabled = b?.enabled === true;
    if (enabled && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new BadRequestException({ code: 'INSIGHTS_EMAIL_INVALID', message: 'Enter a valid e-mail address.' });
    const hour = Number.isInteger(b?.hour) && b.hour >= 0 && b.hour <= 23 ? b.hour : 21;
    return { enabled, to: to || null, hour };
  }

  /** The owner's own login only (`settings.store.edit`). */
  async getEmailPrefs(req: any, storeId: string, employee?: string) {
    const a: any = await this.auth.authorize(req, { storeId, action: 'settings.store.edit', employeeToken: employee });
    const s: any = await this.r.posSettingsModel.findOne({ storeId }).select('insightsEmail').lean();
    const e = s?.insightsEmail ?? {};
    return { success: true, data: { enabled: e.enabled === true, to: e.to ?? null, hour: e.hour ?? 21, canEdit: a.role === 'owner' } };
  }

  async putEmailPrefs(req: any, storeId: string, body: any, employee?: string) {
    const a: any = await this.auth.authorize(req, { storeId, action: 'settings.store.edit', employeeToken: employee });
    const clean = PosInsightsService.cleanEmailPrefs(body);
    await this.r.posSettingsModel.updateOne({ storeId }, { $set: { insightsEmail: { ...clean, lastSentDate: null } }, $setOnInsert: { storeId } }, { upsert: true });
    await this.r.posAuditLogModel.create([{ storeId, employeeId: a.employeeId ?? null, action: 'insights_email_updated', targetId: null, targetType: 'settings', metadata: { enabled: clean.enabled, hour: clean.hour } }]);
    return this.getEmailPrefs(req, storeId, employee);
  }

  /** The store's local calendar day (YYYY-MM-DD) and hour at `now`. */
  static localParts(tz: string, now: Date) {
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
    const g = (t: string) => f.find((x) => x.type === t)?.value ?? '';
    return { day: `${g('year')}-${g('month')}-${g('day')}`, hour: parseInt(g('hour'), 10) };
  }

  /** Hourly: stores whose local hour is their chosen hour and that were not sent today get one end-of-day e-mail. Claim-then-send (a failed send releases the claim). */
  @Cron(process.env.POS_INSIGHTS_EMAIL_CRON || '7 * * * *')
  async hourly(): Promise<void> {
    const r = await this.leases.withLease('pos:insights-email', 20 * 60_000, () => this.sendDue(new Date()));
    if (r === BUSY) this.logger.debug('insights e-mail: another instance holds the lease');
    else if (r.sent) this.logger.log(`insights e-mail: ${r.sent} sent`);
  }

  async sendDue(now: Date): Promise<{ sent: number; failed: number }> {
    const rows: any[] = await this.r.posSettingsModel.find({ 'insightsEmail.enabled': true }).select('storeId insightsEmail').limit(500).lean();
    let sent = 0, failed = 0;
    for (const row of rows) {
      try {
        const e = row.insightsEmail ?? {};
        const store: any = await this.r.storeModel.findById(row.storeId).select('timezone country name').lean();
        const { day, hour } = PosInsightsService.localParts(resolveStoreTimeZone(store), now);
        if (hour !== (e.hour ?? 21) || e.lastSentDate === day || !e.to) continue;
        const claim = await this.r.posSettingsModel.updateOne({ _id: row._id, 'insightsEmail.lastSentDate': { $ne: day } }, { $set: { 'insightsEmail.lastSentDate': day } });
        if (!claim.modifiedCount) continue;
        const { data } = await this.summaryCore(String(row.storeId));
        const ok = await this.email.sendMail(e.to, `${data.storeName || 'Your store'} — end of day`, solvexoEmail('End of day', `<p>${escapeEmailText(data.text)}</p>`, { note: 'You get this because the owner switched on the end-of-day e-mail in POS settings. Switch it off there any time.' }), null, undefined, undefined, null, String(row.storeId));
        if (ok) sent++; else { failed++; await this.r.posSettingsModel.updateOne({ _id: row._id }, { $set: { 'insightsEmail.lastSentDate': null } }); }
      } catch (err: any) { failed++; this.logger.warn(`insights e-mail failed for ${row.storeId}: ${err?.message}`); }
    }
    return { sent, failed };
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
