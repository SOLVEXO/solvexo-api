import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type RewardDocument = Reward & Document;

/** The ways to redeem points (Smile.io's list). `incremental_discount`: the customer chooses how many steps of points to spend. */
export const REWARD_TYPES = ['fixed_discount', 'percentage_discount', 'free_shipping', 'free_product', 'store_credit', 'incremental_discount'] as const;
export type RewardType = (typeof REWARD_TYPES)[number];

@Schema({ timestamps: true })
export class Reward {
  @Prop({ required: true })
  storeId: string;

  @Prop({ required: true })
  name: string;

  @Prop({ type: String, default: null })
  description: string | null;

  @Prop({ required: true })
  pointsCost: number;

  @Prop({ required: true, enum: REWARD_TYPES })
  type: RewardType;

  // amount (fixed_discount, store_credit), percent (percentage_discount), or amount per step (incremental_discount)
  @Prop({ type: Number, default: null })
  discountValue: number | null;

  // for free_product
  @Prop({ type: String, default: null })
  productId: string | null;

  @Prop({ type: Number, default: null })
  stockLimit: number | null;

  @Prop({ type: Number, default: 0 })
  redeemedCount: number;

  @Prop({ type: Boolean, default: true })
  isActive: boolean;

  @Prop({ type: Boolean, default: false })
  isDelete: boolean;
}

export const RewardSchema = SchemaFactory.createForClass(Reward);

RewardSchema.index({ storeId: 1, isActive: 1 });
