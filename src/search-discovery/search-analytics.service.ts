import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { SearchEvent, SearchEventDocument } from './search-discovery.schema';
import { norm, reportableQuery } from './search-discovery.util';

const DAY = 86_400_000;
const MAX_PER_VISIT = 50;
const MAX_EVENTS = 20_000;
const rate = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);

export interface QueryRow { query: string; searches: number; clicks: number; purchases: number; results: number }

/** Search reports: what shoppers searched, opened and bought. Only visits with analytics consent exist to be counted. */
@Injectable()
export class SearchAnalyticsService {
  constructor(
    @InjectModel(SearchEvent.name) private readonly events: Model<SearchEventDocument>,
    private readonly db: DatabaseService,
  ) {}

  /** A search, or a product opened from its results. Ignored unless the visit really exists for this store. */
  async record(storeId: string, body: any): Promise<{ recorded: boolean }> {
    const no = { recorded: false };
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
    const query = reportableQuery(typeof body?.query === 'string' ? body.query : '');
    if (!Types.ObjectId.isValid(storeId) || !/^[A-Za-z0-9_-]{8,64}$/.test(sessionId) || !query) return no;
    const repo = this.db.repositories as any;
    if (!(await repo.storefrontSessionModel.exists({ storeId, sessionId }))) return no;
    const key = { storeId, sessionId, query };

    if (typeof body.slug === 'string' && body.slug) {
      const product: any = await repo.productModel.findOne({ storeId, slug: body.slug.slice(0, 200), isDelete: false }).select('_id').lean();
      if (!product) return no;
      const r = await this.events.updateOne(key, { $addToSet: { clicked: String(product._id) } });
      return { recorded: r.matchedCount > 0 };
    }
    const results = Math.max(0, Math.min(100_000, Math.floor(Number(body.results) || 0)));
    if (!(await this.events.exists(key)) && (await this.events.countDocuments({ storeId, sessionId })) >= MAX_PER_VISIT) return no;
    await this.events.updateOne(key, { $set: { results }, $setOnInsert: { ...key, createdAt: new Date() } }, { upsert: true });
    return { recorded: true };
  }

  /** Events of the period, each marked "bought" when the visit ordered one of the products it opened from the search. */
  private async load(storeId: string, days: number, query?: string) {
    const rows: any[] = await this.events.find({ storeId, createdAt: { $gte: new Date(Date.now() - days * DAY) }, ...(query ? { query } : {}) })
      .sort({ createdAt: -1 }).limit(MAX_EVENTS).lean();
    const repo = this.db.repositories as any;
    const ids = [...new Set(rows.filter((r) => r.clicked.length).map((r) => r.sessionId))];
    const visits: any[] = ids.length ? await repo.storefrontSessionModel.find({ storeId, sessionId: { $in: ids }, converted: true }).select('sessionId orderIds').lean() : [];
    const orderIds = visits.flatMap((v) => v.orderIds ?? []);
    const orders: any[] = orderIds.length ? await repo.orderModel.find({ _id: { $in: orderIds } }).select('sellerOrders.storeId sellerOrders.items.productId').lean() : [];
    const byOrder = new Map(orders.map((o) => [String(o._id), (o.sellerOrders ?? []).filter((s: any) => String(s.storeId) === storeId).flatMap((s: any) => (s.items ?? []).map((i: any) => String(i.productId)))]));
    const bought = new Map(visits.map((v) => [v.sessionId, new Set<string>((v.orderIds ?? []).flatMap((id: string) => byOrder.get(String(id)) ?? []))]));
    return rows.map((r) => ({ ...r, purchased: (r.clicked as string[]).filter((id) => bought.get(r.sessionId)?.has(id)) }));
  }

  async report(storeId: string, days: unknown) {
    const period = [7, 30, 90].includes(Number(days)) ? Number(days) : 30;
    const rows = await this.load(storeId, period);
    const by = new Map<string, QueryRow>();
    for (const r of rows) {
      const q = by.get(r.query) ?? { query: r.query, searches: 0, clicks: 0, purchases: 0, results: r.results };
      q.searches++;
      if (r.clicked.length) q.clicks++;
      if (r.purchased.length) q.purchases++;
      by.set(r.query, q);
    }
    const all = [...by.values()].sort((a, b) => b.searches - a.searches || a.query.localeCompare(b.query));
    return {
      days: period,
      searches: rows.length,
      clickRate: rate(rows.filter((r) => r.clicked.length).length, rows.length),
      purchaseRate: rate(rows.filter((r) => r.purchased.length).length, rows.length),
      top: all.slice(0, 50),
      noResults: all.filter((q) => q.results === 0).slice(0, 50),
      noClicks: all.filter((q) => q.results > 0 && q.clicks === 0).slice(0, 50),
    };
  }

  /** Per product, how often it was opened and bought from this search (last 90 days): the search preview's numbers. */
  async productStats(storeId: string, query: unknown) {
    const q = norm(query).slice(0, 80);
    const out: Record<string, { clicks: number; purchases: number }> = {};
    if (!q) return out;
    for (const r of await this.load(storeId, 90, q)) {
      for (const id of r.clicked) (out[id] ??= { clicks: 0, purchases: 0 }).clicks++;
      for (const id of r.purchased) out[id].purchases++;
    }
    return out;
  }
}
