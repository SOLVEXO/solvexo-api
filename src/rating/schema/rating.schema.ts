import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type RatingDocument = Rating & Document;

@Schema({ _id: false })
class ReviewComment {
  @Prop({ required: true })
  text!: string;

  @Prop({ default: () => new Date() })
  createdAt!: Date;
}
const ReviewCommentSchema = SchemaFactory.createForClass(ReviewComment);

/** One answer to a question the seller added to the review-link form. */
@Schema({ _id: false })
class ExtraAnswer {
  @Prop({ required: true })
  question!: string;

  @Prop({ required: true })
  answer!: string;
}
const ExtraAnswerSchema = SchemaFactory.createForClass(ExtraAnswer);

@Schema({ _id: false })
class SellerReply {
  @Prop({ required: true })
  text!: string;

  @Prop({ default: () => new Date() })
  createdAt!: Date;

  @Prop({ default: () => new Date() })
  updatedAt!: Date;
}
const SellerReplySchema = SchemaFactory.createForClass(SellerReply);

@Schema({ timestamps: true })
export class Rating {
  // Null for a review that came in through a review link (no account, see `source`).
  @Prop({ type: String, default: null })
  userId!: string | null;

  // Null for a review of the whole store (`kind: 'store'`).
  @Prop({ type: String, default: null })
  productId!: string | null;

  // 'product' = about one product (the only kind that existed before), 'store' = about the shop itself,
  // 'service' = about one bookable service, sent through the review link.
  @Prop({ type: String, enum: ['product', 'store', 'service'], default: 'product' })
  kind!: 'product' | 'store' | 'service';

  @Prop({ type: String, default: null })
  serviceId!: string | null;

  // Where it came from: the product page / order page (account holder), the store's common review link, or a link made for one order.
  @Prop({ type: String, enum: ['product_page', 'link', 'order_link', 'booking'], default: 'product_page' })
  source!: 'product_page' | 'link' | 'order_link' | 'booking';

  // The sale a signed link or an appointment belongs to: "order:<id>", "booking:<id>" or "sale:<id>".
  @Prop({ type: String, default: null })
  requestRef!: string | null;

  // Link reviews have no account: the name and contact the person typed (the contact is only for the seller, never shown on the site).
  @Prop({ type: String, default: null })
  reviewerName!: string | null;

  @Prop({ type: String, default: null })
  reviewerContact!: string | null;

  // Normalised contact (lower-case email / digits of the phone, or "order:<id>"): one review per person per target.
  @Prop({ type: String, default: null, select: false })
  contactKey!: string | null;

  @Prop({ type: [ExtraAnswerSchema], default: [] })
  extraAnswers!: ExtraAnswer[];

  // The seller's own switch: show this review in the "Customer reviews" section of the site (needs to be published too).
  @Prop({ default: false })
  showOnSite!: boolean;

  @Prop({ type: String, default: null })
  storeId!: string | null;

  @Prop({ type: String, default: null })
  productVariantId!: string | null;

  @Prop({ type: String, default: null })
  orderId!: string | null;

  @Prop({ type: Number, min: 1, max: 5, default: null })
  rating!: number | null;

  @Prop({ type: [ReviewCommentSchema], default: [] })
  comments!: ReviewComment[];

  @Prop({ type: [String], default: [] })
  media!: string[];

  @Prop({ default: false })
  isAnonymous!: boolean;

  @Prop({ type: SellerReplySchema, default: null })
  sellerReply!: SellerReply | null;

  @Prop({ default: false })
  isFlagged!: boolean;

  // Only meaningful for a store with `Store.reviewModerationEnabled` on —
  // every other store's reviews are created straight to 'published' (see
  // RatingService.addReview), so this defaulting to 'published' is what
  // keeps every pre-existing review, and every review on a store that never
  // opts in, behaving exactly as before this field existed.
  @Prop({ type: String, enum: ['pending', 'published', 'rejected'], default: 'published' })
  status!: 'pending' | 'published' | 'rejected';

  @Prop({ default: false })
  isVerifiedPurchase!: boolean;

  // Buyers who marked this review "helpful" — count is derived, not stored,
  // so it's always consistent with the array (no separate counter to drift).
  @Prop({ type: [String], default: [] })
  helpfulUserIds!: string[];

  @Prop({ default: false })
  isDelete!: boolean;

  createdAt!: Date;
  updatedAt!: Date;
}

export const RatingSchema = SchemaFactory.createForClass(Rating);

RatingSchema.index({ productId: 1 });
RatingSchema.index({ userId: 1 });
RatingSchema.index({ storeId: 1 });
RatingSchema.index({ userId: 1, productId: 1 });
RatingSchema.index({ storeId: 1, kind: 1, status: 1, showOnSite: 1, isDelete: 1, createdAt: -1 });
RatingSchema.index({ storeId: 1, requestRef: 1 }, { partialFilterExpression: { requestRef: { $type: 'string' } } });
// A person (by contact) reviews a product, or the store, once. Only link reviews carry a contactKey, so older rows never enter this index.
RatingSchema.index(
  { storeId: 1, kind: 1, productId: 1, contactKey: 1 },
  { unique: true, partialFilterExpression: { contactKey: { $type: 'string' }, isDelete: false } },
);
