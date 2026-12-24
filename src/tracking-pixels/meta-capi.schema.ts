/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

/** The seller's Meta Conversions API access token. Kept in its OWN collection (not on TrackingPixelSettings) so no existing
 *  settings route or projection can ever hand it out. The token is AES-GCM encrypted and never returned by any route. */
export type MetaCapiCredentialsDocument = MetaCapiCredentials & Document;
@Schema({ timestamps: true, collection: 'tracking_capi_credentials' })
export class MetaCapiCredentials {
  @Prop({ required: true, unique: true }) storeId: string;
  @Prop({ type: String, default: null }) tokenEnc: string | null;
  @Prop({ type: String, default: null }) tokenLast4: string | null;
  /** Meta's "Test events" code. While it is set, events show only in Events Manager's Test tab; the seller clears it to go live. */
  @Prop({ type: String, default: null }) testEventCode: string | null;
  @Prop({ default: false }) enabled: boolean;
}
export const MetaCapiCredentialsSchema = SchemaFactory.createForClass(MetaCapiCredentials);

/** One row per (store, order, event): the unique index is what makes a reload or a double call send an order only once. */
export type MetaCapiEventDocument = MetaCapiEvent & Document;
@Schema({ timestamps: true, collection: 'tracking_capi_events' })
export class MetaCapiEvent {
  @Prop({ required: true }) storeId: string;
  /** The order ids this event covers, sorted and joined: one browser Purchase can cover a multi-order checkout. */
  @Prop({ required: true }) orderKey: string;
  @Prop({ required: true, default: 'Purchase' }) event: string;
  @Prop({ required: true, enum: ['sending', 'sent', 'failed'], default: 'sending' }) status: string;
  @Prop({ type: String, default: null }) error: string | null;
  @Prop({ type: Boolean, default: false }) test: boolean;
}
export const MetaCapiEventSchema = SchemaFactory.createForClass(MetaCapiEvent);
MetaCapiEventSchema.index({ storeId: 1, orderKey: 1, event: 1 }, { unique: true });
MetaCapiEventSchema.index({ storeId: 1, createdAt: -1 });
// Delivery log only: nothing needs it after 60 days.
MetaCapiEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 24 * 3600 });
