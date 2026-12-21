/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export const WOO_STEPS = ['products', 'collections', 'customers', 'orders', 'pages', 'blogs', 'redirects', 'discounts', 'shipping'] as const;
export type WooStep = (typeof WOO_STEPS)[number];

export const UPLOAD_KINDS = ['products_csv', 'wordpress_xml'] as const;
export type UploadKind = (typeof UPLOAD_KINDS)[number];

export class WooStepState {
  status: 'pending' | 'running' | 'done' | 'skipped' | 'failed';
  seen: number;
  created: number;
  updated: number;
  failed: number;
  note: string | null;
}

/** What an uploaded export file held (the records themselves are in woo_upload_records). */
export interface WooUploadInfo {
  fileName: string;
  uploadedAt: Date;
  counts: Record<string, number>;
  warnings: string[];
  /** CSV only: the units its Weight / Length columns use. */
  units?: { weight: string; dimension: string } | null;
}

/** A store's move from WooCommerce: how it is connected (REST API keys and/or uploaded files) and the latest run. One per store. */
@Schema({ timestamps: true, collection: 'woo_migrations' })
export class WooMigration {
  @Prop({ type: Types.ObjectId, required: true, unique: true, index: true }) storeId: Types.ObjectId;
  /** https://shop.example (or with a sub-folder when WordPress lives in one). Null when only files were uploaded. */
  @Prop({ type: String, default: null }) siteUrl: string | null;
  /** Consumer key and secret, encrypted (INTEGRATIONS key). Never returned by the API (the key only as ck_…last4). */
  @Prop({ type: String, default: null }) keyEnc: string | null;
  @Prop({ type: String, default: null }) secretEnc: string | null;
  @Prop({ type: String, default: null }) keyHint: string | null;
  /** 'header' = HTTP Basic; 'query' = the host strips Authorization, so the key goes in the (https) query. */
  @Prop({ type: String, enum: ['header', 'query', null], default: null }) authMode: 'header' | 'query' | null;
  /** 'plain' = the site has no /wp-json/ path (plain permalinks); calls use ?rest_route= instead. */
  @Prop({ type: String, enum: ['pretty', 'plain', null], default: null }) routeMode: 'pretty' | 'plain' | null;
  @Prop({ type: Object, default: null }) siteInfo: { name?: string | null; currency?: string | null; wcVersion?: string | null; wpVersion?: string | null; weightUnit?: string; dimensionUnit?: string; counts?: Record<string, number | null> } | null;
  @Prop({ type: Date, default: null }) connectedAt: Date | null;
  /**
   * The old shop's own server address(es), saved while its domain still pointed there. Once the domain is moved to
   * Solvexo the shop's name no longer reaches the old server, so the sync connects to this address instead (keeping
   * the shop's name for the certificate). Refreshed on every run until the switch-over; never overwritten after it.
   */
  @Prop({ type: [String], default: [] }) sourceIps: string[];
  @Prop({ type: Date, default: null }) sourceIpAt: Date | null;
  /** How the address was saved: found by name at connect time, or typed in by the seller / an admin. */
  @Prop({ type: String, enum: ['dns', 'manual', null], default: null }) sourceIpFrom: 'dns' | 'manual' | null;
  /** The shipping zone made for the store when nothing came over (checked by the seller: see the go-live list). */
  @Prop({ type: Object, default: null }) defaultZone: { zoneId: string; price: number; freeAbove: number | null; basis: string; createdAt: Date } | null;
  /** Uploaded export files (when the host blocks the API, or instead of it for products / pages). */
  @Prop({ type: Object, default: {} }) uploads: Partial<Record<UploadKind, WooUploadInfo>>;

  @Prop({ type: String, enum: ['connected', 'queued', 'running', 'done', 'failed'], default: 'connected' }) status: string;
  @Prop({ type: Object, default: {} }) steps: Partial<Record<WooStep, WooStepState>>;
  /** Records that could not be imported: what and why (latest run, capped). */
  @Prop({ type: [Object], default: [] }) problems: { step: string; ref: string; message: string }[];
  @Prop({ type: Date, default: null }) startedAt: Date | null;
  @Prop({ type: Date, default: null }) finishedAt: Date | null;
  /** Start of the last finished full run over the API: a catch-up asks WooCommerce only for what changed after it. */
  @Prop({ type: Date, default: null }) syncedFrom: Date | null;
  @Prop({ type: String, default: null }) error: string | null;
  @Prop({ type: Boolean, default: false }) catchUp: boolean;
  /** The queue job that is this move's current run; an older job that finds another id here stops. */
  @Prop({ type: String, default: null }) jobId: string | null;
  /** Last minute a run marked the move as alive (a slow step is not a stalled one). */
  @Prop({ type: Date, default: null }) heartbeatAt: Date | null;
  /** What WooCommerce sent in the last full run (unfinished checkouts and the bin left out), for the check report. */
  @Prop({ type: Object, default: null }) wooTotals: { orders: number; sales: Record<string, number> } | null;
  @Prop({ type: Object, default: null }) invites: { status: 'queued' | 'sending' | 'done' | 'failed'; total: number; sent: number; failed: number; startedAt: Date | null; finishedAt: Date | null; error?: string | null } | null;
  @Prop({ type: Object, default: null }) startedBy: { kind: 'seller' | 'admin'; id: string; name?: string } | null;
}
export type WooMigrationDocument = HydratedDocument<WooMigration>;
export const WooMigrationSchema = SchemaFactory.createForClass(WooMigration);

/** WooCommerce record → the Solvexo record it became, so a re-run (API or file) updates instead of duplicating. */
@Schema({ timestamps: true, collection: 'woo_id_links' })
export class WooIdLink {
  @Prop({ type: Types.ObjectId, required: true }) storeId: Types.ObjectId;
  @Prop({ required: true }) kind: string; // product | variant | collection | customer | order | page | blogPost | coupon
  /** The WooCommerce / WordPress id (a category from the CSV, which has no id, is "name:<path>"). */
  @Prop({ required: true }) wooId: string;
  @Prop({ type: Types.ObjectId, required: true }) localId: Types.ObjectId;
  /** Old URL path on the WordPress site, kept for the switch-over redirects ("handle", as the Shopify links call it). */
  @Prop({ type: String, default: null }) handle: string | null;
  /** Products: the category keys it is in, so the collections step can fill each collection. */
  @Prop({ type: [String], default: undefined }) categoryKeys?: string[];
  /** Customers: when the "set your password" email went out, so nobody is emailed twice. */
  @Prop({ type: Date, default: null }) invitedAt: Date | null;
}
export type WooIdLinkDocument = HydratedDocument<WooIdLink>;
export const WooIdLinkSchema = SchemaFactory.createForClass(WooIdLink);
WooIdLinkSchema.index({ storeId: 1, kind: 1, wooId: 1 }, { unique: true });

/** A record from an uploaded export file, kept until the move runs (and replaced by the next upload of that file). */
@Schema({ timestamps: true, collection: 'woo_upload_records' })
export class WooUploadRecord {
  @Prop({ type: Types.ObjectId, required: true }) storeId: Types.ObjectId;
  @Prop({ type: String, enum: UPLOAD_KINDS, required: true }) file: UploadKind;
  /** product | category (products_csv), page | post (wordpress_xml). */
  @Prop({ required: true }) kind: string;
  @Prop({ required: true }) seq: number;
  @Prop({ type: Object, required: true }) data: any;
}
export type WooUploadRecordDocument = HydratedDocument<WooUploadRecord>;
export const WooUploadRecordSchema = SchemaFactory.createForClass(WooUploadRecord);
WooUploadRecordSchema.index({ storeId: 1, kind: 1, seq: 1 });
WooUploadRecordSchema.index({ storeId: 1, file: 1 });
