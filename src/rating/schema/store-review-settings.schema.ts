/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { ContactMode, ExtraQuestion } from '../store-review-settings.util';

export type StoreReviewSettingsDocument = HydratedDocument<StoreReviewSettings>;

/** What the seller chose for the review-link form (one row per store). A store that never saved has none: the defaults apply. */
@Schema({ timestamps: true })
export class StoreReviewSettings {
  _id: string;

  @Prop({ required: true, unique: true })
  storeId: string;

  @Prop({ type: Boolean, default: true }) enabled: boolean;
  @Prop({ type: String, default: 'either' }) contactMode: ContactMode;
  @Prop({ type: Boolean, default: true }) askComment: boolean;
  @Prop({ type: Boolean, default: false }) commentRequired: boolean;
  @Prop({ type: Boolean, default: true }) askPhotos: boolean;
  @Prop({ type: Boolean, default: true }) askProduct: boolean;
  @Prop({ type: [{ _id: false, id: String, label: String, required: Boolean }], default: [] }) extraQuestions: ExtraQuestion[];
  @Prop({ type: String, default: '' }) buttonText: string;
  @Prop({ type: String, default: '' }) thankYouTitle: string;
  @Prop({ type: String, default: '' }) thankYouText: string;
  @Prop({ type: String, default: '' }) redirectUrl: string;

  // Automatic review requests (review-auto.util.ts). Absent until the seller saves a choice.
  @Prop({ type: Object, default: null }) auto: Record<string, any> | null;
}

export const StoreReviewSettingsSchema = SchemaFactory.createForClass(StoreReviewSettings);
