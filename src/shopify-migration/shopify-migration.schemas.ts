/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export const MIGRATION_STEPS = ['products', 'collections', 'customers', 'orders', 'pages', 'blogs', 'redirects', 'discounts', 'giftCards', 'shipping'] as const;
export type MigrationStep = (typeof MIGRATION_STEPS)[number];

export class StepState {
  status: 'pending' | 'running' | 'done' | 'skipped' | 'failed';
  /** Records Shopify sent so far (the export's own count while it runs). */
  seen: number;
  created: number;
  updated: number;
  failed: number;
  note: string | null;
}

/** A store's move from Shopify: the connection and the latest run's progress. One per store. */
@Schema({ timestamps: true, collection: 'shopify_migrations' })
export class ShopifyMigration {
  @Prop({ type: Types.ObjectId, required: true, unique: true, index: true }) storeId: Types.ObjectId;
  @Prop({ required: true }) shopDomain: string;
  @Prop({ type: String, enum: ['client', 'token'], required: true }) authKind: 'client' | 'token';
  @Prop({ type: String, default: null }) clientId: string | null;
  /** Client secret or fixed access token, encrypted (INTEGRATIONS key). Never returned by the API. */
  @Prop({ required: true }) secretEnc: string;
  @Prop({ type: String, default: null }) tokenEnc: string | null;
  @Prop({ type: Date, default: null }) tokenExpiresAt: Date | null;
  @Prop({ type: [String], default: [] }) scopes: string[];
  @Prop({ type: Object, default: null }) shopInfo: { name?: string; currencyCode?: string; primaryDomain?: string; plan?: string; counts?: Record<string, number | null> } | null;

  @Prop({ type: String, enum: ['connected', 'queued', 'running', 'done', 'failed'], default: 'connected' }) status: string;
  @Prop({ type: Object, default: {} }) steps: Partial<Record<MigrationStep, StepState>>;
  /** Rows that could not be imported: what and why (latest run, capped). */
  @Prop({ type: [Object], default: [] }) problems: { step: string; ref: string; message: string }[];
  /** Gift cards cannot be moved with their codes (Shopify never reveals full codes): listed here to reissue. */
  @Prop({ type: [Object], default: [] }) giftCardsToReissue: { lastCharacters: string; balance: number; currency: string; customerEmail: string | null; expiresOn: string | null }[];
  @Prop({ type: Date, default: null }) startedAt: Date | null;
  @Prop({ type: Date, default: null }) finishedAt: Date | null;
  /** Start of the last finished full run: a catch-up sync asks Shopify only for what changed after it. */
  @Prop({ type: Date, default: null }) syncedFrom: Date | null;
  /** The shipping zone made for the store when nothing came over (checked by the seller: see the go-live list). */
  @Prop({ type: Object, default: null }) defaultZone: { zoneId: string; price: number; freeAbove: number | null; basis: string; createdAt: Date } | null;
  @Prop({ type: String, default: null }) error: string | null;
  @Prop({ type: Boolean, default: false }) catchUp: boolean;
  /** The queue job that is this move's current run; an older job that finds another id here stops. */
  @Prop({ type: String, default: null }) jobId: string | null;
  /** Last minute a run marked the move as alive (a slow step is not a stalled one). */
  @Prop({ type: Date, default: null }) heartbeatAt: Date | null;
  /** What Shopify sent in the last run (test orders left out), for the check report: order count and sales per currency. */
  @Prop({ type: Object, default: null }) shopifyTotals: { orders: number; sales: Record<string, number> } | null;
  /** The "set your password" emails to imported customers (sent only when the seller asks). */
  @Prop({ type: Object, default: null }) invites: { status: 'queued' | 'sending' | 'done' | 'failed'; total: number; sent: number; failed: number; startedAt: Date | null; finishedAt: Date | null; error?: string | null } | null;
  @Prop({ type: Object, default: null }) startedBy: { kind: 'seller' | 'admin'; id: string; name?: string } | null;
}
export type ShopifyMigrationDocument = HydratedDocument<ShopifyMigration>;
export const ShopifyMigrationSchema = SchemaFactory.createForClass(ShopifyMigration);

/** Shopify record → the Solvexo record it became, so a re-run updates instead of duplicating, and orders find their products and customers. */
@Schema({ timestamps: true, collection: 'shopify_id_links' })
export class ShopifyIdLink {
  @Prop({ type: Types.ObjectId, required: true }) storeId: Types.ObjectId;
  @Prop({ required: true }) kind: string; // product | variant | collection | customer | order | page | blogPost | discount
  @Prop({ required: true }) shopifyId: string; // numeric tail of the gid
  @Prop({ type: Types.ObjectId, required: true }) localId: Types.ObjectId;
  /** Shopify handle (old URL path), kept for the switch-over redirects. */
  @Prop({ type: String, default: null }) handle: string | null;
  /** Customers: when the "set your password" email went out, so nobody is emailed twice. */
  @Prop({ type: Date, default: null }) invitedAt: Date | null;
}
export type ShopifyIdLinkDocument = HydratedDocument<ShopifyIdLink>;
export const ShopifyIdLinkSchema = SchemaFactory.createForClass(ShopifyIdLink);
ShopifyIdLinkSchema.index({ storeId: 1, kind: 1, shopifyId: 1 }, { unique: true });
