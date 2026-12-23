/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type BookingQuoteDocument = BookingQuote & Document;

/**
 * A price the customer asks for before booking (a wedding shoot, a repair, a custom job). The customer describes the job, the seller answers
 * with price lines and a message that stay open for some days, the customer accepts or declines from a private link. Payment stays between
 * the two of them (the seller marks each line paid when the money arrives): Solvexo only records it.
 */
@Schema({ timestamps: true })
export class BookingQuote {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, required: true }) sellerId: string;
  @Prop({ type: String, default: null }) serviceId: string | null;
  @Prop({ type: String, default: '' }) serviceName: string;
  @Prop({ type: String, required: true, unique: true }) token: string;
  @Prop({ type: String, default: null }) buyerId: string | null;
  @Prop({ type: String, required: true }) customerName: string;
  @Prop({ type: String, default: '' }) customerEmail: string;
  @Prop({ type: String, default: '' }) customerPhone: string;
  /** What the customer wants done. */
  @Prop({ type: String, required: true }) details: string;
  @Prop({ type: String, default: '' }) budget: string;
  @Prop({ type: String, default: '' }) preferredWhen: string;
  @Prop({ type: String, default: '' }) address: string;
  @Prop({ type: String, enum: ['requested', 'quoted', 'accepted', 'declined', 'expired', 'cancelled'], default: 'requested' }) status: string;
  @Prop({ type: [Object], default: [] }) lines: { id: string; label: string; amount: number; paid: boolean }[];
  @Prop({ type: Number, default: 0 }) total: number;
  @Prop({ type: String, default: '' }) currency: string;
  /** The seller's message with the price (what is included, when it can start). */
  @Prop({ type: String, default: '' }) message: string;
  @Prop({ type: Date, default: null }) validUntil: Date | null;
  @Prop({ type: Date, default: null }) quotedAt: Date | null;
  @Prop({ type: Date, default: null }) decidedAt: Date | null;
  @Prop({ type: String, default: '' }) declineReason: string;
  /** Set when the seller turned an accepted quote into a booking. */
  @Prop({ type: String, default: null }) bookingId: string | null;
  @Prop({ default: false }) isDelete: boolean;
}

export const BookingQuoteSchema = SchemaFactory.createForClass(BookingQuote);
BookingQuoteSchema.index({ storeId: 1, status: 1, createdAt: -1 });
