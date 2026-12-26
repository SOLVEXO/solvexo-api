import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type AbandonedCartSettingsDocument = AbandonedCartSettings & Document;

/** One doc per store — same singleton-per-store convention as GiftCardSettings/
 *  LoyaltyProgram. Recovery is ON BY DEFAULT for every store (matches
 *  Shopify's own abandoned-checkout recovery, which is automatic/free/on —
 *  a seller who never visits this settings screen still gets a real
 *  reminder sent), so absence of a doc means "enabled with defaults", never
 *  "disabled" — see AbandonedCartService.getOrDefaultSettings. */
@Schema({ timestamps: true })
export class AbandonedCartSettings {
  @Prop({ required: true, unique: true })
  storeId: string;

  @Prop({ type: Boolean, default: true })
  enabled: boolean;

  // How long a checkout must sit untouched before it counts as abandoned.
  // A multi-seller cart is evaluated against every participating store's own
  // setting — see AbandonedCartService.processAbandonedCarts — so one
  // seller's shorter delay can trigger the single reminder email sooner.
  @Prop({ type: Number, default: 600, min: 5 })
  delayMinutes: number;

  // Who gets the reminder — same choice as Shopify's "To:" field: only customers who agreed to marketing emails (default), or
  // every shopper who left a checkout (people who unsubscribed are never mailed either way).
  @Prop({ type: String, enum: ['subscribed', 'all'], default: 'subscribed' })
  audience: 'subscribed' | 'all';

  // Optional: only customers inside this saved segment of the store get the reminder (null = no extra narrowing).
  @Prop({ type: String, default: null })
  customerSegmentId: string | null;

  @Prop({ type: String, default: "You left something in your cart" })
  subject: string;

  // Supports {{customerName}}, {{storeName}}, {{cartUrl}} tokens — replaced
  // at send time by AbandonedCartService.renderTemplate.
  @Prop({
    type: String,
    default:
      "Hi {{customerName}}, you still have items waiting in your cart at {{storeName}}. Complete your order before they're gone: {{cartUrl}}",
  })
  message: string;

  // An existing coupon code of this store, shown in the reminder as "Your code". Null = no discount. Checked against the
  // store's coupons when saved, so a typo is never mailed to shoppers.
  @Prop({ type: String, default: null })
  discountCode: string | null;

  // Optional second reminder, sent once, `secondReminderDelayHours` after the first one, only if the shopper still has not
  // ordered. Off until the seller switches it on.
  // Drag-and-drop designs (the web app's EmailDesign JSON) and their rendered HTML with {{tags}}; when set they replace the plain text.
  @Prop({ type: Object, default: null }) design: Record<string, unknown> | null;
  @Prop({ type: String, default: null }) html: string | null;
  @Prop({ type: Object, default: null }) secondDesign: Record<string, unknown> | null;
  @Prop({ type: String, default: null }) secondHtml: string | null;

  @Prop({ type: Boolean, default: false })
  secondReminderEnabled: boolean;

  @Prop({ type: Number, default: 24, min: 6, max: 168 })
  secondReminderDelayHours: number;

  @Prop({ type: String, default: 'Still thinking it over?' })
  secondSubject: string;

  @Prop({
    type: String,
    default: "Hi {{customerName}}, your cart at {{storeName}} is still waiting for you. This is our last reminder: {{cartUrl}}",
  })
  secondMessage: string;

  @Prop({ default: false })
  isDelete: boolean;
}

export const AbandonedCartSettingsSchema = SchemaFactory.createForClass(AbandonedCartSettings);
