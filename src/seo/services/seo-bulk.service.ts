import { BadRequestException, Injectable } from '@nestjs/common';
import { DatabaseService } from '@/database/databaseservice';
import { ActivityLogService } from '@/activity-log/activity-log.service';
import { StorefrontCachePurgeService } from '@/storefront/storefront-cache-purge.service';
import { SeoResolutionService } from './seo-resolution.service';
import { BulkSeoItemDto, BulkSeoType } from '../dto/bulk-seo.dto';

export interface BulkSeoRow {
  type: BulkSeoType;
  id: string;
  name: string;
  path: string;
  /** What search engines get when the seller's description is empty. */
  fallbackDescription: string;
  metaTitle: string;
  metaDescription: string;
  keywords: string[];
  noindex: boolean;
}

const plain = (v: unknown): string =>
  String(v ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);

/**
 * One table for every page a seller can write search text for: products, collections, the store's OWN categories (the shared
 * category tree belongs to the platform) and custom pages. Every read and write is filtered by the store.
 */
@Injectable()
export class SeoBulkService {
  constructor(
    private readonly db: DatabaseService,
    private readonly activityLog: ActivityLogService,
    private readonly resolution: SeoResolutionService,
  ) {}

  private source(type: BulkSeoType, storeId: string): { model: any; filter: Record<string, unknown> } {
    const r = this.db.repositories as any;
    const filter = { storeId, isDelete: false };
    if (type === 'product') return { model: r.productModel, filter };
    if (type === 'collection') return { model: r.collectionModel, filter };
    if (type === 'category') return { model: r.categoryModel, filter };
    return { model: r.storePageModel, filter: { ...filter, type: 'custom' } };
  }

  async list(storeId: string, type: BulkSeoType): Promise<BulkSeoRow[]> {
    const { model, filter } = this.source(type, storeId);
    const docs: any[] = await model
      .find(filter)
      .select('name title slug description seo')
      .sort(type === 'page' ? { title: 1 } : { name: 1 })
      .limit(5000)
      .lean();
    const base = { product: '/product/', collection: '/collections/', category: '/category/', page: '/' }[type];
    return docs.map((d) => ({
      type,
      id: String(d._id),
      name: d.name ?? d.title ?? '',
      path: `${base}${d.slug ?? d._id}`,
      fallbackDescription: plain(d.description),
      metaTitle: d.seo?.metaTitle ?? '',
      metaDescription: d.seo?.metaDescription ?? d.seo?.metaDesc ?? '',
      keywords: d.seo?.keywords ?? [],
      noindex: !!d.seo?.noindex,
    }));
  }

  async save(storeId: string, items: BulkSeoItemDto[], actor: { id: string; role?: string }) {
    const byType = new Map<BulkSeoType, BulkSeoItemDto[]>();
    for (const item of items) byType.set(item.type, [...(byType.get(item.type) ?? []), item]);

    let updated = 0;
    const productIds: string[] = [];
    const categoryIds: string[] = [];
    for (const [type, rows] of byType) {
      const { model, filter } = this.source(type, storeId);
      const ops = rows.map((row) => {
        // Only the fields that were sent are written; an emptied field goes back to the automatic text.
        const set: Record<string, unknown> = { 'seo.updatedAt': new Date() };
        if (row.metaTitle !== undefined) set['seo.metaTitle'] = row.metaTitle.trim() || null;
        if (row.metaDescription !== undefined) {
          set['seo.metaDescription'] = row.metaDescription.trim() || null;
          if (type === 'page') set['seo.metaDesc'] = null;
        }
        if (row.noindex !== undefined) set['seo.noindex'] = row.noindex;
        if (row.keywords !== undefined && type !== 'page') {
          set['seo.keywords'] = row.keywords.map((k) => k.trim()).filter(Boolean);
        }
        return { updateOne: { filter: { ...filter, _id: row.id }, update: { $set: set } } };
      });
      const result: any = await model.bulkWrite(ops);
      updated += result?.matchedCount ?? 0;
      if (type === 'product') productIds.push(...rows.map((r) => r.id));
      if (type === 'category') categoryIds.push(...rows.map((r) => r.id));
    }
    if (!updated) throw new BadRequestException('None of these pages belong to this store.');

    await Promise.all([
      ...productIds.map((id) => this.resolution.invalidate('product', id).catch(() => undefined)),
      ...categoryIds.map((id) => this.resolution.invalidate('category', id).catch(() => undefined)),
    ]);
    StorefrontCachePurgeService.purge(storeId);

    await this.activityLog.log({
      storeId,
      category: 'seo',
      action: 'seo_bulk_edited',
      description: `SEO text saved for ${updated} page${updated === 1 ? '' : 's'} (bulk editor)`,
      actorId: actor.id,
      actorRole: actor.role ?? null,
      targetType: 'seo_bulk',
    });
    return { updated };
  }
}
