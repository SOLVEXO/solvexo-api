/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

/**
 * G6.7 — a Google/Apple ID token that has already unlocked owner access. Only the SHA-256 of the token is kept (never the token),
 * and the row disappears once the token could no longer pass the freshness check anyway (TTL on `expiresAt`).
 * The unique `tokenHash` is what makes "used only once" hold even for two simultaneous requests.
 */
@Schema({ timestamps: true, collection: 'used_reauth_tokens' })
export class UsedReauthToken {
  @Prop({ required: true }) tokenHash: string;
  @Prop({ required: true }) provider: string;
  @Prop({ required: true }) sellerId: string;
  @Prop({ required: true, type: Date }) expiresAt: Date;
}
export type UsedReauthTokenDocument = HydratedDocument<UsedReauthToken>;
export const UsedReauthTokenSchema = SchemaFactory.createForClass(UsedReauthToken);
UsedReauthTokenSchema.index({ tokenHash: 1 }, { unique: true });
UsedReauthTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
