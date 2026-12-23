/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type BookingAgentDocument = BookingAgent & Document;

/**
 * A partner who brings customers (a travel agent, a reseller, a hotel desk). The customer types the agent's code when booking; the
 * booking then remembers the agent and the commission rate of that moment. The seller pays the agent themselves: Solvexo only records.
 */
@Schema({ timestamps: true })
export class BookingAgent {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, required: true }) sellerId: string;
  @Prop({ type: String, required: true }) name: string;
  /** Upper-case letters and digits, unique inside the store. */
  @Prop({ type: String, required: true }) code: string;
  @Prop({ type: Number, default: 0, min: 0, max: 100 }) commissionPercent: number;
  @Prop({ type: String, default: null }) email: string | null;
  @Prop({ type: String, default: null }) phone: string | null;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, enum: ['active', 'inactive'], default: 'active' }) status: string;
  @Prop({ default: false }) isDelete: boolean;
}

export const BookingAgentSchema = SchemaFactory.createForClass(BookingAgent);
BookingAgentSchema.index({ storeId: 1, code: 1 }, { unique: true, partialFilterExpression: { isDelete: false } });
