import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type GiftCardTransactionDocument = GiftCardTransaction & Document;

/** Audit ledger for a GiftCard's balance — same convention as LoyaltyTransaction. */
@Schema({ timestamps: true })
export class GiftCardTransaction {
  @Prop({ required: true })
  storeId: string;

  @Prop({ required: true })
  giftCardId: string;

  // 'adjustment' — real "Edit existing card value" (GiftCardsService.adjustBalance):
  // a manual correction/goodwill top-up/deduction, distinct from an 'issue'
  // (the card's original creation) or a checkout 'redeem'/'refund'.
  @Prop({ required: true, enum: ['issue', 'redeem', 'refund', 'adjustment'] })
  type: 'issue' | 'redeem' | 'refund' | 'adjustment';

  @Prop({ required: true })
  amount: number;

  @Prop({ required: true })
  balanceAfter: number;

  @Prop({ type: String, default: null })
  checkoutId: string | null;

  @Prop({ type: String, default: null })
  orderId: string | null;

  @Prop({ type: String, default: null })
  description: string | null;

  // Till sale / top-up paid in CASH: the register shift that took the money and the amount in minor units. A card sold for cash is a liability, not
  // revenue, but the cash is physically in the drawer, so Expected cash includes it (shown as its own line "Gift cards sold (cash)").
  @Prop({ type: String, default: null })
  sessionId: string | null;

  @Prop({ type: Number, default: null })
  cashMinor: number | null;
}

export const GiftCardTransactionSchema = SchemaFactory.createForClass(GiftCardTransaction);

GiftCardTransactionSchema.index({ giftCardId: 1, createdAt: -1 });
GiftCardTransactionSchema.index({ storeId: 1 });
