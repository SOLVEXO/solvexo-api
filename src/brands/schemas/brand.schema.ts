import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

/** A store's own brand: a display name + logo that is matched to Product.vendor (a free-text
 *  string) by name, case-insensitively. A vendor with no Brand row simply has no logo. */
@Schema({ timestamps: true })
export class Brand extends Document {
  @Prop({ required: true, index: true }) storeId: string;
  @Prop({ required: true, trim: true, maxlength: 80 }) name: string;
  /** Lower-cased name — the match key against Product.vendor, unique per store. */
  @Prop({ required: true }) nameKey: string;
  @Prop({ type: String, default: null }) logoUrl: string | null;
}
export const BrandSchema = SchemaFactory.createForClass(Brand);
BrandSchema.index({ storeId: 1, nameKey: 1 }, { unique: true });
