/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type BookingReviewDocument = BookingReview & Document;

/** A customer's rating of one finished appointment (one review per booking). The seller may hide it; hidden reviews are never public. */
@Schema({ timestamps: true })
export class BookingReview {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, required: true }) serviceId: string;
  @Prop({ type: String, required: true }) bookingId: string;
  @Prop({ type: String, default: null }) providerId: string | null;
  @Prop({ type: Number, required: true, min: 1, max: 5 }) rating: number;
  @Prop({ type: String, default: '' }) comment: string;
  /** Only the first name is shown publicly. */
  @Prop({ type: String, default: 'Customer' }) displayName: string;
  @Prop({ type: Boolean, default: false }) hidden: boolean;
}
export const BookingReviewSchema = SchemaFactory.createForClass(BookingReview);
BookingReviewSchema.index({ bookingId: 1 }, { unique: true });
BookingReviewSchema.index({ storeId: 1, serviceId: 1, hidden: 1, createdAt: -1 });
