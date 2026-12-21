import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type TicketSeatHoldDocument = TicketSeatHold & Document;

/**
 * One seat of an event, taken by a buyer. While `expiresAt` is a date it is a short hold (the buyer is choosing / paying);
 * once the buyer's order exists it is claimed (`expiresAt` null, `orderItemId` set) and stays until that order item is cancelled or refunded.
 * The unique index {productId, seatId} is what stops two buyers from getting the same seat.
 */
@Schema({ timestamps: true, collection: 'ticket_seat_holds' })
export class TicketSeatHold {
  @Prop({ required: true }) storeId: string;
  @Prop({ required: true }) productId: string;
  @Prop({ required: true }) seatId: string;
  @Prop({ required: true }) userId: string;
  @Prop({ type: Date, default: null }) expiresAt: Date | null;
  @Prop({ type: String, default: null }) orderId: string | null;
  @Prop({ type: String, default: null }) orderItemId: string | null;
}
export const TicketSeatHoldSchema = SchemaFactory.createForClass(TicketSeatHold);
TicketSeatHoldSchema.index({ productId: 1, seatId: 1 }, { unique: true });
TicketSeatHoldSchema.index({ productId: 1, userId: 1 });
TicketSeatHoldSchema.index({ orderItemId: 1 });
// expired short holds disappear on their own (a claimed seat has expiresAt null and is never touched)
TicketSeatHoldSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
