import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type DigitalKeyStockDocument = DigitalKeyStock & Document;

/**
 * Keys the seller loaded in advance (game keys, voucher / gift codes, software serials) for a product that sells "from a stock of keys".
 * One row per key. A sale claims the oldest available row atomically (available -> sold), so two buyers can never get the same key.
 */
@Schema({ timestamps: true, collection: 'digitalkeystocks' })
export class DigitalKeyStock {
  @Prop({ required: true }) storeId: string;
  @Prop({ required: true }) productId: string;

  @Prop({ required: true }) keyHash: string; // sha256 of the normalised key: store-wide duplicate guard
  @Prop({ required: true, select: false }) keyEnc: string; // AES-GCM copy
  @Prop({ required: true }) keyHint: string; // last 4 chars

  @Prop({ type: String, enum: ['available', 'sold'], default: 'available' }) status: string;
  @Prop({ type: String, default: null }) orderItemId: string | null;
  @Prop({ type: String, default: null }) orderId: string | null;
  @Prop({ type: String, default: null }) customerId: string | null;
  @Prop({ type: Date, default: null }) soldAt: Date | null;
}
export const DigitalKeyStockSchema = SchemaFactory.createForClass(DigitalKeyStock);
DigitalKeyStockSchema.index({ storeId: 1, keyHash: 1 }, { unique: true });
DigitalKeyStockSchema.index({ storeId: 1, productId: 1, status: 1, createdAt: 1 });
DigitalKeyStockSchema.index({ storeId: 1, orderItemId: 1 }, { unique: true, partialFilterExpression: { orderItemId: { $type: 'string' } } });
