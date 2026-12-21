import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type TicketDocument = Ticket & Document;

/** One admission ticket = one unit of a paid order item of a product that has "Sell as event ticket" switched on. */
@Schema({ timestamps: true, collection: 'tickets' })
export class Ticket {
  @Prop({ required: true }) storeId: string;
  @Prop({ required: true }) productId: string;
  @Prop({ required: true }) customerId: string;
  @Prop({ required: true }) orderId: string;
  @Prop({ required: true }) orderItemId: string;
  /** 1..quantity of the order item. */
  @Prop({ required: true, min: 1 }) seq: number;
  /** What the QR code holds and what staff type at the door. Random, unique per store. */
  @Prop({ required: true }) code: string;
  @Prop({ type: String, enum: ['issued', 'used'], default: 'issued' }) status: string;
  @Prop({ type: Date, default: null }) usedAt: Date | null;
  @Prop({ type: String, default: null }) usedBy: string | null;
  /** Assigned seat of an event with a seat map (null = open admission). */
  @Prop({ type: String, default: null }) seatId: string | null;
  @Prop({ type: String, default: null }) seatLabel: string | null;
  /** Set when the ticket e-mail (with the PDF) was handed to the mail system; claimed before sending so it goes out once. */
  @Prop({ type: Date, default: null }) mailedAt: Date | null;
}
export const TicketSchema = SchemaFactory.createForClass(Ticket);
TicketSchema.index({ storeId: 1, code: 1 }, { unique: true });
TicketSchema.index({ storeId: 1, orderItemId: 1, seq: 1 }, { unique: true });
TicketSchema.index({ storeId: 1, customerId: 1 });
TicketSchema.index({ storeId: 1, productId: 1, createdAt: -1 });
