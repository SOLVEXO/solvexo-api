/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type ReviewRequestDocument = HydratedDocument<ReviewRequest>;

export const REQUEST_SOURCES = ['order', 'booking', 'sale'] as const;
export type RequestSource = (typeof REQUEST_SOURCES)[number];

export const REQUEST_STATUSES = ['scheduled', 'sending', 'sent', 'reviewed', 'skipped', 'failed'] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

/** One "please review" for one sale / appointment of one store. The unique key makes collecting idempotent. */
@Schema({ timestamps: true })
export class ReviewRequest {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, enum: REQUEST_SOURCES, required: true }) source: RequestSource;
  @Prop({ type: String, required: true }) sourceId: string;

  @Prop({ type: String, default: '' }) label: string; // "#1042", "Haircut", "POS-00012"
  @Prop({ type: String, default: '' }) customerName: string;
  @Prop({ type: String, default: null }) email: string | null;
  @Prop({ type: String, default: null }) phone: string | null;

  // What the due date was worked out from; a shipped order that is later delivered is re-timed once.
  @Prop({ type: String, default: 'delivered' }) basis: string;
  @Prop({ type: Date, required: true }) dueAt: Date;
  @Prop({ type: String, enum: REQUEST_STATUSES, default: 'scheduled' }) status: RequestStatus;
  @Prop({ type: String, default: null }) reason: string | null;
  @Prop({ default: 0 }) attempts: number;
  @Prop({ type: Date, default: null }) claimedAt: Date | null;

  @Prop({ type: [{ _id: false, channel: String, kind: String, ok: Boolean, at: Date }], default: [] })
  deliveries: { channel: string; kind: 'request' | 'reminder'; ok: boolean; at: Date }[];

  @Prop({ type: Date, default: null }) sentAt: Date | null;
  @Prop({ type: Date, default: null }) remindAt: Date | null;
  @Prop({ type: Date, default: null }) remindedAt: Date | null;
  @Prop({ type: Date, default: null }) reviewedAt: Date | null;
  @Prop({ type: Date, default: null }) optedOutAt: Date | null;

  createdAt?: Date;
  updatedAt?: Date;
}

export const ReviewRequestSchema = SchemaFactory.createForClass(ReviewRequest);
ReviewRequestSchema.index({ storeId: 1, source: 1, sourceId: 1 }, { unique: true });
ReviewRequestSchema.index({ status: 1, dueAt: 1 });
ReviewRequestSchema.index({ status: 1, remindAt: 1 });
ReviewRequestSchema.index({ storeId: 1, createdAt: -1 });
