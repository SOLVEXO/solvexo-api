/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';
import { SeoMeta, SeoMetaSchema } from '../../seo/schemas/seo-meta.schema';
import { Translation, TranslationSchema } from '@/common/schemas/translation.schema';

export type CollectionDocument = Collection & Document;

/**
 * A named, curated, per-store product grouping — the primitive the app had
 * nothing for before this (only a single flat `Store.pinnedProductIds`
 * list, which can't represent "New Arrivals" and "Sale" existing at once).
 * Two real types, matching how a serious commerce platform's own collections
 * work: `manual` (seller hand-picks and orders exact products, like
 * `pinnedProductIds` but named/repeatable) and `automatic` (a rule — category
 * and/or tag match — resolved fresh at read time, never stored per-product,
 * so it never goes stale as the catalog changes).
 */
@Schema({ timestamps: true })
export class Collection {
  @Prop({ required: true })
  storeId: string;

  @Prop({ required: true, trim: true })
  name: string;

  // Unique per store (not globally) — see CollectionsService's own slug
  // generator, scoped by storeId unlike the shared generateUniqueSlug()
  // helper (which checks uniqueness globally, right for Store/Category but
  // wrong for a per-store child entity like this one).
  @Prop({ required: true, trim: true, lowercase: true })
  slug: string;

  /** The seller chose this URL handle themselves (Search engine listing): renaming the collection no longer regenerates it. */
  @Prop({ type: Boolean, default: false })
  slugCustom: boolean;

  @Prop({ type: String, default: null })
  description: string | null;

  @Prop({ type: String, default: null })
  image: string | null;

  @Prop({ type: String, enum: ['manual', 'automatic'], default: 'manual' })
  type: 'manual' | 'automatic';

  // Only meaningful when type === 'manual' — ordered, like pinnedProductIds.
  @Prop({ type: [String], default: [] })
  productIds: string[];

  // Only meaningful when type === 'automatic' — resolved at read time by
  // CollectionsService.resolveProducts, never persisted per-product.
  @Prop({
    type: {
      categoryId: { type: String, default: null },
      tags: { type: [String], default: [] },
      matchType: { type: String, enum: ['all', 'any'], default: 'any' },
      titleContains: { type: String, default: null },
      vendor: { type: String, default: null },
      productType: { type: String, default: null },
      priceMin: { type: Number, default: null },
      priceMax: { type: Number, default: null },
      inStock: { type: Boolean, default: false },
    },
    default: () => ({ categoryId: null, tags: [], matchType: 'any', titleContains: null }),
  })
  rules: { categoryId: string | null; tags: string[]; matchType: 'all' | 'any'; titleContains?: string | null; vendor?: string | null; productType?: string | null; priceMin?: number | null; priceMax?: number | null; inStock?: boolean };

  // How the products on this collection's page are ordered until the shopper picks another sort.
  // 'manual' = the seller's own order (manual collections) / newest first (automatic ones).
  @Prop({ type: String, enum: ['manual', 'newest', 'oldest', 'title_asc', 'title_desc', 'price_asc', 'price_desc', 'best_rated', 'best_selling'], default: 'manual' })
  defaultSort: string;

  @Prop({ type: String, enum: ['active', 'draft'], default: 'draft' })
  status: 'active' | 'draft';

  // Which of this store's own Collection alternate templates
  // (`collection-template` module, `resourceType:'collection'`) this named
  // collection renders through — e.g. `'default'` vs a seller-created
  // `'sale'` template with different merchandising sections. Always a real,
  // existing `templateKey` for the store; `CollectionDetailPage` falls back
  // to `'default'` if the referenced template was since deleted.
  @Prop({ type: String, default: 'default' })
  templateKey: string;

  @Prop({ type: Number, default: 0 })
  sortOrder: number;

  @Prop({ type: SeoMetaSchema, default: () => ({}) })
  seo: SeoMeta;

  // Translations for multi-language support. Map of locale -> Translation.
  @Prop({ type: Map, of: TranslationSchema, default: {} })
  translations: Map<string, Translation>;

  @Prop({ type: Boolean, default: false })
  isDelete: boolean;
}

export const CollectionSchema = SchemaFactory.createForClass(Collection);

CollectionSchema.index({ storeId: 1, slug: 1 }, { unique: true, partialFilterExpression: { isDelete: false } });
CollectionSchema.index({ storeId: 1, status: 1 });
