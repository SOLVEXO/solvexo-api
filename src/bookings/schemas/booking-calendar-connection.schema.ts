/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type BookingCalendarConnectionDocument = BookingCalendarConnection & Document;

/** The seller's Google Calendar, linked to ONE store. The refresh token is stored encrypted and never leaves the server. */
@Schema({ timestamps: true })
export class BookingCalendarConnection {
  @Prop({ type: String, required: true, unique: true }) storeId: string;
  @Prop({ type: String, required: true }) sellerId: string;

  /** AES-GCM blob (see credential-encryption.util). */
  @Prop({ type: String, required: true, select: false }) refreshTokenEnc: string;
  @Prop({ type: String, default: 'primary' }) calendarId: string;

  /** A time that is busy in Google Calendar cannot be booked. */
  @Prop({ type: Boolean, default: true }) blockBusy: boolean;
  /** A video appointment gets a Google Meet link when it is confirmed. */
  @Prop({ type: Boolean, default: true }) createMeet: boolean;

  @Prop({ type: String, enum: ['active', 'error'], default: 'active' }) status: string;
  @Prop({ type: String, default: null }) lastError: string | null;
  @Prop({ type: Date, default: null }) lastSyncAt: Date | null;
  @Prop({ type: Date, default: null }) connectedAt: Date | null;
}

export const BookingCalendarConnectionSchema = SchemaFactory.createForClass(BookingCalendarConnection);
