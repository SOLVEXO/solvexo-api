/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type WhatsAppSendLogDocument = HydratedDocument<WhatsAppSendLog>;

/** One order / appointment / review message to a customer and what Meta said happened to it. Kept for 90 days. */
@Schema({ timestamps: true })
export class WhatsAppSendLog {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, required: true }) event: string;
  @Prop({ type: String, required: true }) to: string;
  @Prop({ type: String, default: null }) providerMessageId: string | null;
  // sent = Meta accepted it; delivered / read / failed come from the delivery report.
  @Prop({ type: String, enum: ['sent', 'delivered', 'read', 'failed'], required: true }) status: string;
  @Prop({ type: String, default: null }) error: string | null;
  createdAt?: Date;
}

export const WhatsAppSendLogSchema = SchemaFactory.createForClass(WhatsAppSendLog);
WhatsAppSendLogSchema.index({ storeId: 1, createdAt: -1 });
WhatsAppSendLogSchema.index({ providerMessageId: 1 }, { partialFilterExpression: { providerMessageId: { $type: 'string' } } });
WhatsAppSendLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });
