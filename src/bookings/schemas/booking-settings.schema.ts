/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type BookingSettingsDocument = BookingSettings & Document;

export type GuestFieldRule = 'required' | 'optional' | 'hidden';
export const GUEST_FIELD_RULES: GuestFieldRule[] = ['required', 'optional', 'hidden'];

/**
 * The seller's own booking rules for the whole store (one row per store, no row = the defaults below):
 *  - whether a visitor may book WITHOUT an account, and which contact details they are asked for;
 *  - holidays / closed days that apply to EVERY service and every staff member at once.
 */
@Schema({ timestamps: true })
export class BookingSettings {
  @Prop({ type: String, required: true }) storeId: string;
  /** false = the customer must sign in (the behaviour before this setting existed). */
  @Prop({ type: Boolean, default: false }) allowGuest: boolean;
  @Prop({ type: String, enum: GUEST_FIELD_RULES, default: 'required' }) guestName: GuestFieldRule;
  @Prop({ type: String, enum: GUEST_FIELD_RULES, default: 'required' }) guestPhone: GuestFieldRule;
  @Prop({ type: String, enum: GUEST_FIELD_RULES, default: 'required' }) guestEmail: GuestFieldRule;
  @Prop({ type: String, enum: GUEST_FIELD_RULES, default: 'optional' }) guestNote: GuestFieldRule;
  /** Send the booking reminder as an SMS too (through the store's own SMS gateway; costs the seller their SMS credit). Off by default. */
  @Prop({ type: Boolean, default: false }) smsReminders: boolean;
  /** Days after a booking ends before private answers (ID numbers) are deleted. */
  @Prop({ type: Number, default: 30, min: 1, max: 365 }) sensitiveRetentionDays: number;
  /** Store-wide days off, "YYYY-MM-DD" in the store's own calendar. */
  @Prop({ type: [{ _id: false, date: { type: String, required: true }, reason: { type: String, default: '' } }], default: [] })
  closedDays: { date: string; reason: string }[];
}
export const BookingSettingsSchema = SchemaFactory.createForClass(BookingSettings);
BookingSettingsSchema.index({ storeId: 1 }, { unique: true });
