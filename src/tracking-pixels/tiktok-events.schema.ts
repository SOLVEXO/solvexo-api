/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

/** The seller's TikTok Events API access token. Own collection (like the Meta one) so no settings route or projection can hand it out.
 *  AES-GCM encrypted, never returned by any route. Delivery rows go to the shared `tracking_capi_events` collection (event 'TikTokPurchase'). */
export type TikTokEventsCredentialsDocument = TikTokEventsCredentials & Document;
@Schema({ timestamps: true, collection: 'tracking_tiktok_credentials' })
export class TikTokEventsCredentials {
  @Prop({ required: true, unique: true }) storeId: string;
  @Prop({ type: String, default: null }) tokenEnc: string | null;
  @Prop({ type: String, default: null }) tokenLast4: string | null;
  /** TikTok's "Test events" code. While it is set, events show only in Events Manager's Test events tab; the seller clears it to go live. */
  @Prop({ type: String, default: null }) testEventCode: string | null;
  @Prop({ default: false }) enabled: boolean;
}
export const TikTokEventsCredentialsSchema = SchemaFactory.createForClass(TikTokEventsCredentials);
