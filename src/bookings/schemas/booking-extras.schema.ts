/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type ClientNoteDocument = ClientNote & Document;
export type WaitlistEntryDocument = WaitlistEntry & Document;

/** The seller's PRIVATE note about one client (allergies, colour formula, preferences). Never shown to the client. */
@Schema({ timestamps: true })
export class ClientNote {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, required: true }) clientKey: string;
  @Prop({ type: String, default: '' }) note: string;
  @Prop({ type: String, default: null }) updatedBy: string | null;
}
export const ClientNoteSchema = SchemaFactory.createForClass(ClientNote);
ClientNoteSchema.index({ storeId: 1, clientKey: 1 }, { unique: true });

/** "Tell me when a time opens up": a customer waiting for a full day. Notified once when a booking on that day is freed. */
@Schema({ timestamps: true })
export class WaitlistEntry {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, required: true }) serviceId: string;
  @Prop({ type: String, default: null }) providerId: string | null;
  @Prop({ type: Date, required: true }) date: Date;
  @Prop({ type: String, required: true }) buyerId: string;
  @Prop({ type: String, default: null }) customerName: string | null;
  @Prop({ type: String, default: null }) customerEmail: string | null;
  @Prop({ type: String, enum: ['waiting', 'notified', 'booked', 'cancelled'], default: 'waiting' }) status: string;
  @Prop({ type: Date, default: null }) notifiedAt: Date | null;
}
export const WaitlistEntrySchema = SchemaFactory.createForClass(WaitlistEntry);
WaitlistEntrySchema.index({ serviceId: 1, date: 1, status: 1 });
WaitlistEntrySchema.index({ buyerId: 1, storeId: 1 });
WaitlistEntrySchema.index({ buyerId: 1, serviceId: 1, date: 1 }, { unique: true });
