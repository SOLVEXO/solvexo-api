/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { attachResourceHooks } from '../../common/resource-events';
import { Document, Types } from 'mongoose';

export type UserDocument = User & Document;

@Schema({ timestamps: true })
export class User {


 @Prop()
  name: string;

  // lowercase+trim: defense-in-depth so every write path stores this
  // consistently — auth.service.ts's emailScope() is what makes every
  // lookup match it back.
  @Prop({ required: true, lowercase: true, trim: true })
  email: string;

  // null = a legacy/apex-era global account (works on every store, same as
  // before this field existed). A non-null value means this account was
  // created through THAT specific store's own storefront — a genuinely
  // separate identity from any other account sharing the same email,
  // exactly like a real Shopify store's own customer accounts. Uniqueness
  // is enforced on {storeId, email} below, not on email alone, so the same
  // email can have one row per store plus at most one legacy null row.
  @Prop({ type: String, default: null })
  storeId: string | null;

  @Prop({ required: false})
  providerId: string;
  
  @Prop({ required: false  })
  authProvider: string;

  @Prop()
  phone: string;

  @Prop()
  address: string;


  @Prop()
  password: string;

  /** Wrong-password streak and the temporary lock it causes (see auth/login-lockout.util). */
  @Prop({ type: Number, default: 0 })
  failedLoginCount: number;

  @Prop({ type: Date, default: null })
  lockedUntil: Date | null;

  @Prop()
  otp: string;
  
   @Prop()
   otpExpiresAt: Date;

  // Wrong-guess counter for the current OTP (see common/otp.util.ts); reset when a code is issued.
  @Prop({ default: 0 })
  otpAttempts: number;

  @Prop({ default: false })
  isVerified: boolean;


  @Prop({ default: null })
  profileImage: string;


  @Prop({required: false })
  fcmToken: string;

  @Prop({required: false , default: "active" })
  status: string;

    @Prop({required: true})
  role: string;


    @Prop({default: false })
    isDelete: boolean ;

    // One Stripe Customer object per platform user, shared across every seller's
    // subscription plan they subscribe to (a buyer should never get a second
    // Stripe Customer just because they joined a second store's plan).
    @Prop({ type: String, default: null, index: true })
    stripeCustomerId: string | null;

    // Explicit buyer currency choice (see UpdateProfileDto.currencyPreference)
    // — null means "not yet chosen", in which case CheckoutService falls
    // back to a guest-style cookie/location-based default rather than
    // forcing one. Once set here, it's the cross-device source of truth and
    // is never silently overridden by IP/locale detection again.
    @Prop({ type: String, default: null })
    currencyPreference: string | null;

    // Language preference for the storefront and emails. Defaults to 'en'.
    @Prop({ type: String, default: 'en' })
    languagePreference: string;

    // Bumped whenever this account is suspended/deactivated so any
    // already-issued JWT is invalidated on its next request — see
    // JwtAuthGuard, which rejects a token whose tokenVersion claim doesn't
    // match this current DB value.
    @Prop({ default: 0 })
    tokenVersion: number;

  /** Last time this buyer signed in (email, Google, Facebook...). Shown to the seller on the customer's profile. */
  @Prop({ type: Date, default: null })
  lastSignInAt: Date | null;

  /** Guest checkout session (no account, no password) — see GuestSessionService. */
  @Prop({ type: Boolean, default: false })
  isGuest: boolean;

  /** A guest's real email (entered at checkout) — used for confirmation emails and to attach their orders to an
   *  account created later with the same email. `email` itself is synthetic for guests. */
  @Prop({ type: String, default: null })
  contactEmail: string | null;
}



export const UserSchema = SchemaFactory.createForClass(User);

// Replaces the old bare unique index on `email` alone — see migration
// script `scripts/migrate-user-store-scoped-email.ts`, which must run once
// against any pre-existing database before this is enforced there (a fresh
// database gets this correctly via autoIndex with no migration needed).
UserSchema.index({ storeId: 1, email: 1 }, { unique: true });
// Guest checkout (see GuestSessionService): a password-less session row; `email` is a synthetic un-guessable address,
// the buyer's real email lives in `contactEmail`.
UserSchema.index({ storeId: 1, isGuest: 1, contactEmail: 1 });

// Merchant webhooks: a new store customer (not a guest-checkout session, not a platform-wide account) signals customer.created.
attachResourceHooks(UserSchema, 'customer', { onCreate: true, onUpdate: false, createFilter: (d: any) => !!d.storeId && !d.isGuest && (d.role === 'user' || !d.role) });
