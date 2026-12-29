import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type LoyaltyMemberDocument = LoyaltyMember & Document;

@Schema({ timestamps: true })
export class LoyaltyMember {
  @Prop({ required: true })
  storeId: string;

  @Prop({ required: true })
  userId: string;

  @Prop({ type: Number, default: 0 })
  pointsBalance: number;

  // never decreases on redeem — used purely to compute tier
  @Prop({ type: Number, default: 0 })
  lifetimePoints: number;

  @Prop({ type: String, default: null })
  currentTier: string | null;

  @Prop({ type: Date, default: Date.now })
  lastActivityAt: Date;

  /** 'MM-DD' (no year is asked). Points come once a year, and only if it was saved 30 days before the day (Smile.io's rules). */
  @Prop({ type: String, default: null })
  birthday: string | null;

  @Prop({ type: Date, default: null })
  birthdaySetAt: Date | null;

  @Prop({ type: Date, default: null })
  birthdayAwardedAt: Date | null;

  /** Set once, so sign-up points are never given twice. */
  @Prop({ type: Date, default: null })
  signupAwardedAt: Date | null;

  /** Levels whose entry bonus this member already had. */
  @Prop({ type: [String], default: [] })
  rewardedTiers: string[];

  /** Networks already paid for. */
  @Prop({ type: [String], default: [] })
  socialClaimed: string[];

  @Prop({ type: Date, default: null })
  expiryWarnedAt: Date | null;

  /** This member's own share code. */
  @Prop({ type: String, default: null })
  referralCode: string | null;

  /** userId of the member whose link brought this customer. */
  @Prop({ type: String, default: null })
  referredBy: string | null;

  @Prop({ type: Date, default: null })
  referralRewardedAt: Date | null;

  @Prop({ type: String, default: null })
  referralOrderId: string | null;

  @Prop({ type: Number, default: 0 })
  referralPointsGiven: number;
}

export const LoyaltyMemberSchema = SchemaFactory.createForClass(LoyaltyMember);

LoyaltyMemberSchema.index({ storeId: 1, userId: 1 }, { unique: true });
LoyaltyMemberSchema.index({ storeId: 1, lastActivityAt: 1 });
LoyaltyMemberSchema.index({ storeId: 1, referralCode: 1 }, { unique: true, partialFilterExpression: { referralCode: { $type: 'string' } } });
LoyaltyMemberSchema.index({ storeId: 1, referredBy: 1 });
