/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

@Schema({ timestamps: true, collection: 'search_configs' })
export class SearchConfig {
  @Prop({ required: true, unique: true }) storeId: string;
  /** Groups of words that mean the same thing for this store (e.g. sofa / couch / settee). */
  @Prop({ type: [{ _id: false, terms: [String] }], default: [] }) synonyms: { terms: string[] }[];
  /** For an exact query, these products come first. */
  @Prop({ type: [{ _id: false, query: String, productIds: [String] }], default: [] }) pinned: { query: string; productIds: string[] }[];
  @Prop({ type: [{ _id: false, key: String, enabled: Boolean, label: String }], default: [] }) filters: { key: string; enabled: boolean; label?: string }[];
  /** Which sort choices shoppers get, and in what order (empty = all, default order). */
  @Prop({ type: [{ _id: false, key: String, enabled: Boolean }], default: [] }) sorts: { key: string; enabled: boolean }[];
  /** Show "(12)" product counts next to each filter value. */
  @Prop({ type: Boolean, default: true }) showCounts: boolean;
  /** Product boosts; missing = derived from the older `pinned` list. */
  @Prop({ type: [{ _id: false, productId: String, terms: [String] }], default: undefined }) boosts?: { productId: string; terms: string[] }[];
  /** Search behaviour; missing = the defaults in `searchBehaviour`. */
  @Prop({ type: String, default: 'last' }) outOfStock: string;
  @Prop({ type: [String], default: undefined }) resultTypes?: string[];
  @Prop({ type: [String], default: undefined }) predictiveTypes?: string[];
  /** Per filter: value groups, order, swatches, AND matching (cleaned by `cleanValueSettings`). */
  @Prop({ type: [Object], default: [] }) values: Record<string, unknown>[];
  /** A value with no matching product: 'hide' it, show it at the 'end', or keep the 'default' order. */
  @Prop({ type: String, default: 'hide' }) emptyValues: string;
}
export type SearchConfigDocument = HydratedDocument<SearchConfig>;
export const SearchConfigSchema = SchemaFactory.createForClass(SearchConfig);

/** One row per store + searched phrase that found nothing. */
@Schema({ timestamps: false, collection: 'search_misses' })
export class SearchMiss {
  @Prop({ required: true }) storeId: string;
  @Prop({ required: true }) query: string;
  @Prop({ default: 0 }) count: number;
  @Prop({ type: Date, default: Date.now }) lastAt: Date;
}
export type SearchMissDocument = HydratedDocument<SearchMiss>;
export const SearchMissSchema = SchemaFactory.createForClass(SearchMiss);
SearchMissSchema.index({ storeId: 1, query: 1 }, { unique: true });
SearchMissSchema.index({ lastAt: 1 }, { expireAfterSeconds: 90 * 86_400 });

/** One search a consenting visitor made in one visit, with what they opened from the results. Kept 90 days. */
@Schema({ timestamps: false, collection: 'search_events' })
export class SearchEvent {
  @Prop({ required: true }) storeId: string;
  @Prop({ required: true }) sessionId: string;
  @Prop({ required: true }) query: string;
  @Prop({ type: Number, default: 0 }) results: number;
  @Prop({ type: [String], default: [] }) clicked: string[];
  @Prop({ type: Date, default: Date.now }) createdAt: Date;
}
export type SearchEventDocument = HydratedDocument<SearchEvent>;
export const SearchEventSchema = SchemaFactory.createForClass(SearchEvent);
SearchEventSchema.index({ storeId: 1, sessionId: 1, query: 1 }, { unique: true });
SearchEventSchema.index({ storeId: 1, createdAt: -1 });
SearchEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 86_400 });
