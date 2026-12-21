import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type StoreCampaignDocument = HydratedDocument<StoreCampaign>;

/** One popup / banner / bar / gate of a store (see campaign-validate.util.ts for the shape of `design` and `rules`). */
@Schema({ timestamps: true, collection: 'store_campaigns', minimize: false })
export class StoreCampaign {
  @Prop({ type: String, required: true })
  storeId: string;

  @Prop({ type: String, required: true, trim: true, maxlength: 120 })
  name: string;

  @Prop({ type: String, required: true })
  kind: string;

  /** Only `live` campaigns are sent to shoppers. */
  @Prop({ type: String, default: 'draft' })
  status: string;

  @Prop({ type: Object, default: {} })
  design: Record<string, unknown>;

  @Prop({ type: Object, default: {} })
  rules: Record<string, unknown>;

  @Prop({ type: Object, default: { views: 0, clicks: 0, closes: 0, conversions: 0 } })
  stats: { views: number; clicks: number; closes: number; conversions: number };

  @Prop({ type: Date, default: null })
  publishedAt: Date | null;
}

export const StoreCampaignSchema = SchemaFactory.createForClass(StoreCampaign);
StoreCampaignSchema.index({ storeId: 1, status: 1 });
StoreCampaignSchema.index({ storeId: 1, updatedAt: -1 });
