import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type StoreFontDocument = HydratedDocument<StoreFont>;

/** One font file a store uploaded (for its Brand Kit / theme fonts). One row per family + weight + style. */
@Schema({ timestamps: true })
export class StoreFont {
  @Prop({ type: String, required: true })
  storeId: string;

  @Prop({ type: String, required: true })
  family: string;

  @Prop({ type: Number, default: 400 })
  weight: number;

  @Prop({ type: String, enum: ['normal', 'italic'], default: 'normal' })
  style: 'normal' | 'italic';

  @Prop({ type: String, enum: ['woff2', 'woff', 'ttf', 'otf'], required: true })
  format: 'woff2' | 'woff' | 'ttf' | 'otf';

  @Prop({ type: String, required: true })
  url: string;

  @Prop({ type: String, required: true })
  publicId: string;

  @Prop({ type: Number, default: 0 })
  bytes: number;
}

export const StoreFontSchema = SchemaFactory.createForClass(StoreFont);
StoreFontSchema.index({ storeId: 1, family: 1, weight: 1, style: 1 }, { unique: true });
