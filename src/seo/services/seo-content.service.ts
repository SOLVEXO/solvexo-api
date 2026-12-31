/* eslint-disable prettier/prettier */
import { diffFields } from '@/activity-log/activity-log-format.util';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { DatabaseService } from '@/database/databaseservice';
import { ActivityLogService } from '@/activity-log/activity-log.service';
import { SeoResolutionService } from './seo-resolution.service';
import { UpdateSeoMetaDto } from '../dto/update-seo-meta.dto';
import { UpdateProductSeoDto } from '../dto/update-product-seo.dto';
import { normalizeUrlHandle, recordHandleRedirect } from '@/common/url-handle.util';
import { assertSafeSeoDestination, storeSeoHosts } from './seo-url-safety.util';
import { toCsv } from '@/analytics/utils/csv.util';
import { StorefrontCachePurgeService } from '@/storefront/storefront-cache-purge.service';

/**
 * Manages the embedded `.seo` field on content entities. Category methods
 * live here from Phase 2 (admin-only, root categories are admin-curated
 * anyway); Product/Store/Page methods are added in Phase 7 for the seller
 * side — same service, same cache-invalidation discipline, so content SEO
 * logic isn't duplicated per entity type.
 */
@Injectable()
export class SeoContentService {
  constructor(
    private readonly db: DatabaseService,
    private readonly activityLog: ActivityLogService,
    private readonly resolution: SeoResolutionService,
  ) {}

  async getCategorySeo(categoryId: string) {
    const category = await this.db.repositories.categoryModel.findById(categoryId).lean();
    if (!category) throw new NotFoundException('Category not found.');
    return (category as any).seo ?? {};
  }

  async updateCategorySeo(categoryId: string, dto: UpdateSeoMetaDto, actor: { id: string; name?: string; role?: string }) {
    if (dto.canonicalUrlOverride) assertSafeSeoDestination(dto.canonicalUrlOverride, [], 'The canonical address');

    const category = await this.db.repositories.categoryModel.findById(categoryId);
    if (!category || (category as any).isDelete) throw new NotFoundException('Category not found.');

    const merged = { ...(category as any).seo?.toObject?.() ?? (category as any).seo, ...dto, updatedAt: new Date() };
    (category as any).seo = merged;
    await category.save();

    await this.resolution.invalidate('category', categoryId);

    await this.activityLog.log({
      category: 'seo',
      action: 'category_seo_updated',
      description: `SEO meta updated for category "${(category as any).name}"`,
      actorId: actor.id,
      actorName: actor.name ?? null,
      actorRole: actor.role ?? null,
      targetId: categoryId,
      targetType: 'category_seo',
    });

    return merged;
  }

  /**
   * Resolves the context an AI provider (or a seller preview) needs to
   * generate a suggestion, plus the store/seller pair used for ownership
   * checks and entitlement/credit-wallet lookups. Product context includes
   * its category/store names; category/store need no further lookup.
   */
  async getEntityContext(entityType: 'product' | 'category' | 'store', entityId: string) {
    if (entityType === 'product') {
      const product = await this.db.repositories.productModel.findById(entityId).lean();
      if (!product) throw new NotFoundException('Product not found.');
      const [category, store] = await Promise.all([
        (product as any).categoryId && /^[a-f\d]{24}$/i.test(String((product as any).categoryId)) ? this.db.repositories.categoryModel.findById((product as any).categoryId).lean() : null,
        this.db.repositories.storeModel.findById((product as any).storeId).lean(),
      ]);
      return {
        name: (product as any).name,
        description: (product as any).description ?? null,
        categoryName: (category as any)?.name ?? null,
        storeName: (store as any)?.name ?? null,
        storeId: (product as any).storeId,
        sellerId: (product as any).sellerId,
      };
    }
    if (entityType === 'category') {
      const category = await this.db.repositories.categoryModel.findById(entityId).lean();
      if (!category) throw new NotFoundException('Category not found.');
      return { name: (category as any).name, description: (category as any).description ?? null, categoryName: null, storeName: null, storeId: null, sellerId: null };
    }
    const store = await this.db.repositories.storeModel.findById(entityId).lean();
    if (!store) throw new NotFoundException('Store not found.');
    return {
      name: (store as any).name,
      description: (store as any).description ?? null,
      categoryName: null,
      storeName: null,
      storeId: (store as any)._id.toString(),
      sellerId: (store as any).sellerId,
    };
  }

  /** Writes an AI-generated (or seller-authored) suggestion onto the entity's `.seo`, marking `aiGenerated` appropriately, and busts the resolution cache. */
  async applySeoSuggestion(
    entityType: 'product' | 'category' | 'store',
    entityId: string,
    fields: { metaTitle?: string; metaDescription?: string; keywords?: string[] },
    aiGenerated: boolean,
  ) {
    // Branched explicitly (rather than a union-typed `model` variable) —
    // Mongoose's `findById` overload set isn't compatible across distinct
    // Model<T> types, so a union variable fails to type-check.
    const doc: any = entityType === 'product'
      ? await this.db.repositories.productModel.findById(entityId)
      : entityType === 'category'
        ? await this.db.repositories.categoryModel.findById(entityId)
        : await this.db.repositories.storeModel.findById(entityId);
    if (!doc) throw new NotFoundException(`${entityType} not found.`);

    const current = (doc).seo?.toObject?.() ?? (doc).seo ?? {};
    (doc).seo = { ...current, ...fields, aiGenerated, updatedAt: new Date() };
    await doc.save();

    await this.resolution.invalidate(entityType, entityId);
    // A store's own pages (store / product) are also cached at the edge; a platform category is not part of any store.
    if (entityType === 'store') StorefrontCachePurgeService.purge(entityId);
    else if (entityType === 'product') StorefrontCachePurgeService.purge(String(doc.storeId));
  }

  // ── Seller-facing: Product SEO (Phase 7) ─────────────────────────────────

  async listProductSeo(storeId: string, query: { page?: number; limit?: number }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const filter = { storeId, isDelete: false };

    const [items, total] = await Promise.all([
      this.db.repositories.productModel.find(filter).select('name slug seo images').sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.db.repositories.productModel.countDocuments(filter),
    ]);

    const withCompleteness = items.map((p: any) => ({
      _id: p._id, name: p.name, slug: p.slug, seo: p.seo ?? {},
      completeness: computeSeoCompleteness(p.seo, !!p.images?.length),
    }));
    return { items: withCompleteness, pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
  }

  async getProductSeo(storeId: string, productId: string) {
    const product = await this.db.repositories.productModel.findOne({ _id: productId, storeId, isDelete: false }).lean();
    if (!product) throw new NotFoundException('Product not found.');
    // The page address travels with the SEO form (it is edited in the same "Search engine listing").
    return { ...((product as any).seo ?? {}), urlHandle: (product as any).slug ?? '' };
  }

  async updateProductSeo(storeId: string, productId: string, input: UpdateProductSeoDto, actor: { id: string; name?: string; role?: string }) {
    const { urlHandle, ...dto } = input;
    if (dto.canonicalUrlOverride) assertSafeSeoDestination(dto.canonicalUrlOverride, await storeSeoHosts(this.db, storeId), 'The canonical address');

    const product = await this.db.repositories.productModel.findOne({ _id: productId, storeId, isDelete: false });
    if (!product) throw new NotFoundException('Product not found.');

    // A changed URL handle: checked for the store first, so a clash never leaves the SEO text half saved.
    let renamedFrom: string | null = null;
    if (urlHandle !== undefined && String(urlHandle).trim() !== '') {
      const handle = normalizeUrlHandle(urlHandle);
      if (handle !== (product as any).slug) {
        const clash = await this.db.repositories.productModel.findOne({ storeId, slug: handle, isDelete: false, _id: { $ne: productId } }).select('_id').lean();
        if (clash) throw new ConflictException(`Another product already uses /product/${handle}. Choose a different URL handle.`);
        renamedFrom = (product as any).slug ?? null;
        (product as any).slug = handle;
        (product as any).slugCustom = true;
      }
    }

    const merged = { ...(product as any).seo?.toObject?.() ?? (product as any).seo, ...dto, aiGenerated: false, updatedAt: new Date() };
    (product as any).seo = merged;
    try {
      await product.save();
    } catch (err: any) {
      if (err?.code === 11000) throw new ConflictException('Another product already uses that URL handle. Choose a different one.');
      throw err;
    }
    if (renamedFrom) await recordHandleRedirect(this.db.repositories.seoRedirectModel, storeId, '/product', renamedFrom, (product as any).slug);

    await this.resolution.invalidate('product', productId);
    StorefrontCachePurgeService.purge(storeId);

    await this.activityLog.log({
      storeId, category: 'seo', action: 'product_seo_updated',
      description: renamedFrom ? `SEO meta updated for product "${(product as any).name}" (URL handle ${renamedFrom} → ${(product as any).slug})` : `SEO meta updated for product "${(product as any).name}"`,
      actorId: actor.id, actorName: actor.name ?? null, actorRole: actor.role ?? null,
      targetId: productId, targetType: 'product_seo',
    });

    return { ...merged, urlHandle: (product as any).slug };
  }

  /**
   * Applies a token-templated title/description to the products matching the filter.
   * Safe by default: a title or description the seller already wrote is NEVER replaced (only empty fields are filled), unless
   * `overwrite` is set. `dryRun` returns the same counts and a sample of before/after texts without saving anything.
   */
  async bulkApplyProductTemplate(
    storeId: string,
    template: { titleTemplate?: string; descriptionTemplate?: string; categoryId?: string; onlyMissing?: boolean; overwrite?: boolean; dryRun?: boolean },
    actor: { id: string; name?: string; role?: string },
  ): Promise<BulkTemplateResult> {
    const titleTemplate = String(template.titleTemplate ?? '').trim();
    const descriptionTemplate = String(template.descriptionTemplate ?? '').trim();
    if (!titleTemplate && !descriptionTemplate) throw new BadRequestException('Write a title or a description template first.');
    const unknown = unknownTemplateTokens(titleTemplate + ' ' + descriptionTemplate);
    if (unknown.length) throw new BadRequestException(`Unknown placeholder${unknown.length > 1 ? 's' : ''}: ${unknown.map((t) => '{{' + t + '}}').join(', ')}. You can use ${TEMPLATE_TOKENS.map((t) => '{{' + t + '}}').join(', ')}.`);
    if (template.categoryId && !Types.ObjectId.isValid(String(template.categoryId))) throw new BadRequestException('Unknown category.');

    const overwrite = template.overwrite === true || template.onlyMissing === false;
    const dryRun = template.dryRun === true;
    const store: any = await this.db.repositories.storeModel.findById(storeId).select('name').lean();
    const filter: Record<string, any> = { storeId, isDelete: false };
    if (template.categoryId) filter.categoryId = template.categoryId;

    const products = await this.db.repositories.productModel.find(filter).select('name vendor seo').lean() as any[];
    const ops: any[] = [];
    const sample: BulkTemplateSample[] = [];
    let skipped = 0;
    for (const product of products) {
      const titleBefore: string = product.seo?.metaTitle ?? '';
      const descriptionBefore: string = product.seo?.metaDescription ?? '';
      const titleAfter = titleTemplate && (overwrite || !titleBefore.trim()) ? clip(renderProductTemplate(titleTemplate, product, store), 200) : titleBefore;
      const descriptionAfter = descriptionTemplate && (overwrite || !descriptionBefore.trim()) ? clip(renderProductTemplate(descriptionTemplate, product, store), 500) : descriptionBefore;
      const titleChanges = titleAfter !== titleBefore && titleAfter.trim() !== '';
      const descriptionChanges = descriptionAfter !== descriptionBefore && descriptionAfter.trim() !== '';
      if (!titleChanges && !descriptionChanges) { skipped++; continue; }
      if (sample.length < 10) sample.push({ _id: String(product._id), name: product.name, titleBefore, titleAfter: titleChanges ? titleAfter : titleBefore, descriptionBefore, descriptionAfter: descriptionChanges ? descriptionAfter : descriptionBefore });
      const set: Record<string, unknown> = { 'seo.updatedAt': new Date() };
      if (titleChanges) set['seo.metaTitle'] = titleAfter;
      if (descriptionChanges) set['seo.metaDescription'] = descriptionAfter;
      ops.push({ updateOne: { filter: { _id: product._id, storeId }, update: { $set: set } } });
    }
    const result: BulkTemplateResult = { dryRun, updated: dryRun ? 0 : ops.length, willChange: ops.length, skipped, total: products.length, overwrite, sample };
    if (dryRun || ops.length === 0) return result;

    for (let i = 0; i < ops.length; i += 500) await this.db.repositories.productModel.bulkWrite(ops.slice(i, i + 500));
    await Promise.all(ops.map((op) => this.resolution.invalidate('product', String(op.updateOne.filter._id)).catch(() => undefined)));
    StorefrontCachePurgeService.purge(storeId);

    await this.activityLog.log({
      storeId, category: 'seo', action: 'product_seo_bulk_applied',
      description: `Bulk SEO template applied to ${ops.length} product${ops.length === 1 ? '' : 's'}${overwrite ? ' (replacing written text)' : ' (empty fields only)'}`,
      actorId: actor.id, actorName: actor.name ?? null, actorRole: actor.role ?? null,
      targetType: 'product_seo_bulk',
      metadata: { updated: ops.length, skipped, overwrite, titleTemplate, descriptionTemplate, categoryId: template.categoryId ?? null },
    });

    return result;
  }

  async exportProductSeoCsv(storeId: string): Promise<string> {
    const products = await this.db.repositories.productModel.find({ storeId, isDelete: false }).select('name slug seo images').lean();
    const headers = ['Product', 'Slug', 'Meta Title', 'Meta Description', 'Keywords', 'Noindex', 'AI Generated', 'Completeness %'];
    const rows = (products as any[]).map((p) => [
      p.name, p.slug, p.seo?.metaTitle ?? '', p.seo?.metaDescription ?? '', (p.seo?.keywords ?? []).join('; '),
      p.seo?.noindex ? 'yes' : 'no', p.seo?.aiGenerated ? 'yes' : 'no', computeSeoCompleteness(p.seo, !!p.images?.length),
    ]);
    return toCsv(headers, rows);
  }

  // ── Seller-facing: read-only category view (Phase 7) ─────────────────────

  async listStoreCategoriesSeo(storeId: string) {
    const store = await this.db.repositories.storeModel.findById(storeId).lean();
    if (!store) throw new NotFoundException('Store not found.');
    const categoryIds = new Set<string>();
    if ((store as any).categoryId) categoryIds.add((store as any).categoryId);

    const products = await this.db.repositories.productModel.find({ storeId, isDelete: false }).select('subCategoryId').lean();
    for (const p of products as any[]) if (p.subCategoryId) categoryIds.add(p.subCategoryId);

    return this.db.repositories.categoryModel.find({ _id: { $in: [...categoryIds] } }).select('name seo').lean();
  }

  // ── Seller-facing: Collections SEO (Shopify parity: collections are the seller's own landing pages) ──

  async listStoreCollectionsSeo(storeId: string) {
    return this.db.repositories.collectionModel
      .find({ storeId, isDelete: false })
      .select('name slug status seo.metaTitle seo.metaDescription')
      .sort({ name: 1 })
      .lean();
  }

  async updateCollectionSeo(storeId: string, collectionId: string, dto: { metaTitle?: string | null; metaDescription?: string | null; urlHandle?: string | null }, actor: { id: string; name?: string; role?: string }) {
    if (!/^[a-f0-9]{24}$/i.test(String(collectionId))) throw new NotFoundException('Collection not found.');
    const set: Record<string, unknown> = {};
    if (dto.metaTitle !== undefined) set['seo.metaTitle'] = String(dto.metaTitle ?? '').trim().slice(0, 200) || null;
    if (dto.metaDescription !== undefined) set['seo.metaDescription'] = String(dto.metaDescription ?? '').trim().slice(0, 500) || null;
    set['seo.updatedAt'] = new Date();
    const colBefore: any = await this.db.repositories.collectionModel.findOne({ _id: collectionId, storeId, isDelete: false }).select('slug seo.metaTitle seo.metaDescription').lean();
    if (!colBefore) throw new NotFoundException('Collection not found.');
    // A changed URL handle: the old address keeps working (301), the new one must be free in this store.
    let renamedFrom: string | null = null;
    if (dto.urlHandle !== undefined && dto.urlHandle !== null && String(dto.urlHandle).trim() !== '') {
      const handle = normalizeUrlHandle(dto.urlHandle);
      if (handle !== colBefore.slug) {
        const clash = await this.db.repositories.collectionModel.findOne({ storeId, slug: handle, isDelete: false, _id: { $ne: collectionId } }).select('_id').lean();
        if (clash) throw new ConflictException(`Another collection already uses /collections/${handle}. Choose a different URL handle.`);
        set.slug = handle;
        set.slugCustom = true;
        renamedFrom = colBefore.slug ?? null;
      }
    }
    let updated: any;
    try {
      updated = await this.db.repositories.collectionModel
        .findOneAndUpdate({ _id: collectionId, storeId, isDelete: false }, { $set: set }, { new: true })
        .select('name slug status seo.metaTitle seo.metaDescription')
        .lean();
    } catch (err: any) {
      if (err?.code === 11000) throw new ConflictException('Another collection already uses that URL handle. Choose a different one.');
      throw err;
    }
    if (!updated) throw new NotFoundException('Collection not found.');
    if (renamedFrom) await recordHandleRedirect(this.db.repositories.seoRedirectModel, storeId, '/collections', renamedFrom, updated.slug);

    await this.activityLog.log({
      storeId, category: 'seo', action: 'collection_seo_updated',
      description: `SEO meta updated for collection "${(updated as any).name}"`,
      actorId: actor.id, actorName: actor.name ?? null, actorRole: actor.role ?? null,
      targetId: collectionId, targetType: 'collection_seo',
      metadata: (() => {
        const changes = diffFields(colBefore?.seo ?? {}, { metaTitle: set['seo.metaTitle'], metaDescription: set['seo.metaDescription'] }, ['metaTitle', 'metaDescription']);
        return changes.length ? { changes } : null;
      })(),
    });
    StorefrontCachePurgeService.purge(storeId);
    return updated;
  }

  // ── Seller-facing: Store page-builder pages SEO (Phase 7) ─────────────────

  async getPageSeo(storeId: string, pageId: string) {
    const store = await this.db.repositories.storeModel.findById(storeId).lean();
    if (!store) throw new NotFoundException('Store not found.');
    return (store as any).seo?.pages?.[pageId] ?? {};
  }

  async updatePageSeo(storeId: string, pageId: string, dto: { metaTitle?: string; metaDescription?: string; ogImage?: string; noindex?: boolean }, actor: { id: string; name?: string; role?: string }) {
    const store = await this.db.repositories.storeModel.findById(storeId);
    if (!store) throw new NotFoundException('Store not found.');

    const seo = (store as any).seo ?? {};
    const pageBefore = { ...(seo.pages?.[pageId] ?? {}) };
    seo.pages = { ...(seo.pages ?? {}), [pageId]: { ...(seo.pages?.[pageId] ?? {}), ...dto } };
    (store as any).seo = seo;
    await store.save();

    await this.activityLog.log({
      storeId, category: 'seo', action: 'page_seo_updated',
      description: `SEO meta updated for page "${pageId}"`,
      actorId: actor.id, actorName: actor.name ?? null, actorRole: actor.role ?? null,
      targetId: pageId, targetType: 'page_seo',
      metadata: (() => { const changes = diffFields(pageBefore, dto as any, Object.keys(dto)); return changes.length ? { changes } : null; })(),
    });

    return seo.pages[pageId];
  }
}

/** 0-100 heuristic: title present, description present, at least 3 keywords, has a share image (its own, or the product photo the storefront uses automatically). Used for the product-list completeness badge and CSV export — the full rule-based audit score lives in SeoAuditService (Phase 8). */
export function computeSeoCompleteness(seo: any, hasPhoto = false): number {
  if (!seo) return hasPhoto ? 10 : 0;
  let score = 0;
  if (seo.metaTitle) score += 35;
  if (seo.metaDescription) score += 35;
  if (seo.keywords?.length >= 3) score += 20;
  if (seo.ogImage || hasPhoto) score += 10;
  return score;
}

export const TEMPLATE_TOKENS = ['productName', 'storeName', 'vendor'];

export interface BulkTemplateSample { _id: string; name: string; titleBefore: string; titleAfter: string; descriptionBefore: string; descriptionAfter: string }
export interface BulkTemplateResult { dryRun: boolean; updated: number; willChange: number; skipped: number; total: number; overwrite: boolean; sample: BulkTemplateSample[] }

/** Placeholders a seller wrote that the template engine does not know (a typo used to be silently replaced by nothing). */
export function unknownTemplateTokens(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/\{\{(\w+)\}\}/g)) if (!TEMPLATE_TOKENS.includes(m[1])) found.add(m[1]);
  return [...found];
}

function clip(text: string, max: number): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

export function renderProductTemplate(template: string, product: any, store?: any): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key) => {
    if (key === 'productName') return product.name ?? '';
    if (key === 'storeName') return store?.name ?? '';
    if (key === 'vendor') return product.vendor ?? '';
    return '';
  });
}
