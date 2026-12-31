/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

/** The conversation on the store's WhatsApp number: what customers wrote and what the seller answered. */
@Schema({ timestamps: true, collection: 'whatsappchatmessages' })
export class WhatsAppChatMessage {
  @Prop({ required: true }) storeId: string;
  /** The customer's number, digits with country code. */
  @Prop({ required: true }) contactKey: string;
  @Prop({ type: String, default: null, maxlength: 120 }) contactName: string | null;
  @Prop({ type: String, enum: ['in', 'out'], required: true }) direction: 'in' | 'out';
  @Prop({ type: String, default: '', maxlength: 4096 }) text: string;
  /** 'text', or what the customer sent instead (image, audio, ...). */
  @Prop({ type: String, default: 'text' }) type: string;
  @Prop({ type: String, default: null }) providerMessageId: string | null;
  @Prop({ type: String, default: null }) status: string | null;
  @Prop({ type: String, default: null }) error: string | null;
  @Prop({ type: Boolean, default: false }) readBySeller: boolean;
  @Prop({ type: Date, required: true }) sentAt: Date;
}
export type WhatsAppChatMessageDocument = WhatsAppChatMessage & Document;
export const WhatsAppChatMessageSchema = SchemaFactory.createForClass(WhatsAppChatMessage);
WhatsAppChatMessageSchema.index({ storeId: 1, contactKey: 1, sentAt: -1 });
// Meta re-delivers webhooks: one message is stored once.
WhatsAppChatMessageSchema.index({ storeId: 1, providerMessageId: 1 }, { unique: true, partialFilterExpression: { providerMessageId: { $type: 'string' } } });
