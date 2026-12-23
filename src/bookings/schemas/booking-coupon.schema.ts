/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type BookingCouponDocument = BookingCoupon & Document;

/**
 * A discount code for appointments. `percent` and `fixed` are ordinary promo codes; `certificate` is a gift certificate: a code with a
 * money balance the customer spends over one or several bookings. The seller sells or gives it outside the platform.
 */
@Schema({ timestamps: true })
export class BookingCoupon {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, required: true }) sellerId: string;
  @Prop({ type: String, required: true }) code: string;
  @Prop({ type: String, enum: ['percent', 'fixed', 'certificate'], required: true }) kind: string;
  /** Percent (1-100), fixed amount, or the certificate's starting value. */
  @Prop({ type: Number, required: true, min: 0 }) value: number;
  /** Certificates only: what is still left to spend. */
  @Prop({ type: Number, default: 0, min: 0 }) balance: number;
  @Prop({ type: Number, default: 0, min: 0 }) minPrice: number;
  /** Empty = every service. */
  @Prop({ type: [String], default: [] }) serviceIds: string[];
  /** 0 = unlimited. */
  @Prop({ type: Number, default: 0, min: 0 }) maxUses: number;
  @Prop({ type: Number, default: 0, min: 0 }) usedCount: number;
  @Prop({ type: Date, default: null }) startsAt: Date | null;
  @Prop({ type: Date, default: null }) endsAt: Date | null;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, default: null }) recipientEmail: string | null;
  @Prop({ type: String, enum: ['active', 'inactive'], default: 'active' }) status: string;
  @Prop({ default: false }) isDelete: boolean;
}

export const BookingCouponSchema = SchemaFactory.createForClass(BookingCoupon);
BookingCouponSchema.index({ storeId: 1, code: 1 }, { unique: true, partialFilterExpression: { isDelete: false } });
