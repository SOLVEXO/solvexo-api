/* eslint-disable prettier/prettier */
import type { PriceRule } from '../utils/pricing.util';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type BookableServiceDocument = BookableService & Document;

/** Plain embedded snapshot shape — follows this codebase's existing pattern for
 * embedded objects (see Payout.payoutMethodSnapshot: `type: Object` + a TS
 * type annotation, not a separately-decorated Mongoose sub-schema class). */
export interface InPersonAddress {
  addressLine1: string;
  city: string;
  phone: string;
}

/**
 * A sellable, bookable appointment offering (e.g. "60-minute consultation",
 * "Home cleaning visit"). Parallel to Product/ProductVariant — a brand-new
 * domain, not built on top of the physical/digital checkout pipeline.
 *
 * `inPersonAddress` is an embedded snapshot, deliberately NOT a reference to
 * POS's `StoreLocation` — that schema documents itself as scoped to POS
 * (registers/employees/sales) only, never products/checkout/bookings.
 */
@Schema({ timestamps: true })
export class BookableService {
  @Prop({ type: String, required: true }) sellerId: string;
  @Prop({ type: String, required: true }) storeId: string;

  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, required: true }) slug: string;
  @Prop({ type: String, default: '' }) description: string;
  @Prop({ type: [String], default: [] }) images: string[];
  @Prop({ type: String, default: null }) categoryId: string | null;

  @Prop({ type: Number, required: true }) durationMinutes: number;
  @Prop({ type: Number, required: true }) price: number;
  @Prop({ type: String, default: 'USD' }) currency: string;

  @Prop({ type: Number, default: 1 }) capacityPerSlot: number;
  @Prop({ type: Number, default: 24 }) cancellationWindowHours: number;

  @Prop({ type: [String], enum: ['in_person', 'virtual', 'customer_address'], default: [] })
  locationTypes: string[];

  // Embedded snapshot — see interface doc comment above for why this is NOT a
  // StoreLocation reference.
  @Prop({ type: Object, default: null })
  inPersonAddress: InPersonAddress | null;

  // 'online': the buyer pays by card when booking (needs the store's Stripe Connect account).
  // 'pay_later': the booking is confirmed at once and the seller collects the price themselves (cash, transfer, wallet) when the
  // appointment happens, so it works for stores in any country. No money passes through the platform either way.
  @Prop({ type: String, enum: ['online', 'pay_later'], default: 'online' }) paymentMode: string;
  /** slots = the customer picks a free time (weekly hours). departures = the customer books seats on a fixed date the seller added. */
  @Prop({ type: String, enum: ['slots', 'departures', 'rental'], default: 'slots' }) bookingMode: string;
  /** Rentals: items the seller owns, shortest and longest rental in days, refundable deposit per item. The service price is the price per day. */
  @Prop({ type: Number, default: 1, min: 1 }) rentalUnits: number;
  @Prop({ type: Number, default: 1, min: 1 }) rentalMinDays: number;
  @Prop({ type: Number, default: 30, min: 1 }) rentalMaxDays: number;
  @Prop({ type: Number, default: 0, min: 0 }) rentalDeposit: number;

  // Hours before the appointment the customer is reminded (in-app + email). 0 = no reminder.
  @Prop({ type: Number, default: 24, min: 0, max: 72 }) reminderHours: number;

  // Scheduling rules: free minutes after each appointment, earliest/latest a customer may book, and an advance paid by card.
  @Prop({ type: Number, default: 0, min: 0, max: 120 }) bufferMinutes: number;
  /** Where the team goes for visits to the customer's address, and the travel fee for each place. Empty = anywhere, no fee. */
  @Prop({ type: [Object], default: [] }) serviceAreas: { id: string; name: string; places: string[]; travelFee: number }[];
  /** Minutes after the start time the technician may arrive ("between 10:00 and 12:00"). 0 = at the exact time. */
  @Prop({ type: Number, default: 0, min: 0, max: 480 }) arrivalWindowMinutes: number;
  /** With several staff: 'first' = the first free person, 'round_robin' = the person with the fewest upcoming bookings. */
  @Prop({ type: String, enum: ['first', 'round_robin'], default: 'first' }) assignment: string;
  /** How many staff members one booking needs at the same time (a panel, a two-person crew). 1 = one person. */
  @Prop({ type: Number, default: 1, min: 1, max: 4 }) providersPerBooking: number;
  /** A fixed video-call link (a Zoom / Meet personal room) every online booking of this service shows. */
  @Prop({ type: String, default: null }) meetingUrl: string | null;
  // Travel time added after each visit at the customer's address (only for services that are visit-only).
  @Prop({ type: Number, default: 0, min: 0, max: 180 }) travelMinutes: number;
  // Rooms / chairs / machines this service needs: a time is only bookable while at least one of them is free.
  @Prop({ type: [String], default: [] }) resourceIds: string[];
  @Prop({ type: Number, default: 0, min: 0, max: 720 }) minNoticeHours: number;
  @Prop({ type: Number, default: 90, min: 1, max: 365 }) maxAdvanceDays: number;
  // With paymentMode 'online' this is the part charged by card when booking. With 'pay_later' it is an ADVANCE the customer sends
  // by transfer (bank / Easypaisa / JazzCash) and proves with a receipt; the seller approves it and only then is the booking confirmed.
  @Prop({ type: Number, default: 0, min: 0, max: 90 }) depositPercent: number;
  /** How long seats stay held while the advance has not arrived (1-168 hours). Only used with an advance. */
  @Prop({ type: Number, default: 24, min: 1, max: 168 }) advanceHoldHours: number;
  /** The rest of the price is due this many days before the start (0 = pay it at the appointment, no balance reminders). */
  @Prop({ type: Number, default: 0, min: 0, max: 60 }) balanceDueDaysBefore: number;
  /**
   * Cancellation tiers: cancelling with LESS than `withinHours` before the start costs `chargePercent` % of the price. The tier with the
   * smallest `withinHours` still above the hours left wins; none = free. Empty = the older window + fee settings below are used.
   */
  /** Weekend / season / evening / last-minute price rules (see utils/pricing.util.ts). */
  @Prop({ type: [Object], default: [] }) priceRules: PriceRule[];
  /** Trip / class page content: the plan day by day and what the price covers. */
  @Prop({ type: [Object], default: [] }) itinerary: { title: string; text: string }[];
  @Prop({ type: [String], default: [] }) included: string[];
  @Prop({ type: [String], default: [] }) excluded: string[];
  @Prop({ type: [Object], default: [] }) cancellationTiers: { withinHours: number; chargePercent: number }[];

  // Questions asked while booking, paid extras, the cancellation policy shown (and accepted) at booking, what happens to a late
  // cancel / no-show, and how many people one booking may cover (a class).
  @Prop({ type: [Object], default: [] }) questions: { id: string; label: string; type: string; required: boolean; options: string[] }[];
  @Prop({ type: [Object], default: [] }) addons: { id: string; name: string; price: number }[];
  /** Named prices the customer picks a quantity of (Adult / Child ...). Empty = the one flat `price`. */
  /** Asked about EACH person on a booking (name, age, passport...). Empty = nothing is asked per person. */
  @Prop({ type: [Object], default: [] }) personQuestions: { id: string; label: string; type: string; required: boolean; options: string[] }[];
  /** Room types for stays and trips (Single / Double ...): the customer picks rooms for the travellers and each room can add an extra. Empty = no rooms asked. */
  @Prop({ type: [Object], default: [] }) roomTypes: { id: string; name: string; capacity: number; extra: number }[];
  @Prop({ type: [Object], default: [] }) priceOptions: { id: string; name: string; price: number; min: number; max: number }[];
  @Prop({ type: String, default: '' }) cancellationPolicy: string;
  // 'block' = no cancelling inside the free-cancellation window; 'allow' = allowed, but the fee below is recorded for the seller to collect.
  @Prop({ type: String, enum: ['block', 'allow'], default: 'block' }) lateCancelPolicy: string;
  @Prop({ type: Number, default: 0, min: 0, max: 100 }) noShowFeePercent: number;
  @Prop({ type: Number, default: 1, min: 1, max: 50 }) maxPartySize: number;

  @Prop({ type: String, enum: ['active', 'inactive', 'draft'], default: 'draft' }) status: string;
  @Prop({ default: false }) isDelete: boolean;
}

export const BookableServiceSchema = SchemaFactory.createForClass(BookableService);
BookableServiceSchema.index({ storeId: 1, status: 1 });
BookableServiceSchema.index({ sellerId: 1 });
