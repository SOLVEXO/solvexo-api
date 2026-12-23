/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';
import { InPersonAddress } from './bookable-service.schema';
import { generateCheckInCode } from '../utils/check-in-code.util';

export type BookingDocument = Booking & Document;

/**
 * One payment the customer has to make to the seller outside the platform (bank / Easypaisa / JazzCash transfer): the advance that
 * confirms the booking, or the balance due before the start. The customer uploads a receipt, the seller approves or rejects it.
 * `Booking.amountPaid` / `balanceDue` stay the totals everything else (reports, finance, clients) reads.
 */
@Schema({ _id: true })
export class PaymentRequest {
  @Prop({ type: String, enum: ['advance', 'balance', 'share'], required: true }) kind: string;
  /** For a `share`: one companion's part of a group booking, paid by that person through their own link. */
  @Prop({ type: String, default: null }) payerName: string | null;
  @Prop({ type: String, default: null }) payerEmail: string | null;
  @Prop({ type: String, default: null }) shareToken: string | null;
  @Prop({ type: Number, required: true, min: 0 }) amount: number;
  @Prop({ type: Date, default: null }) dueAt: Date | null;
  @Prop({ type: String, enum: ['awaiting', 'submitted', 'paid', 'rejected', 'void'], default: 'awaiting' }) status: string;
  /** The seller's payment details as they were when the request was made. */
  @Prop({ type: [Object], default: [] }) instructions: { label: string; details: string }[];
  @Prop({ type: Object, default: null }) proof: { publicId: string; fileName: string; mimeType: string; size: number; uploadedAt: Date } | null;
  @Prop({ type: String, default: null }) reference: string | null;
  @Prop({ type: String, default: null }) senderName: string | null;
  @Prop({ type: Number, default: 0 }) submissionCount: number;
  @Prop({ type: String, default: null }) rejectionReason: string | null;
  @Prop({ type: Date, default: null }) paidAt: Date | null;
  @Prop({ type: String, enum: ['proof', 'seller', null], default: null }) paidVia: string | null;
  /** Reminder stamps so a job never mails twice: the first reminder, and the one on the due day. */
  @Prop({ type: Date, default: null }) remindedAt: Date | null;
  @Prop({ type: Date, default: null }) finalRemindedAt: Date | null;
  /** When the seller was last nudged about a receipt nobody has looked at (once per 12 hours). */
  @Prop({ type: Date, default: null }) sellerRemindedAt: Date | null;
  @Prop({ type: [Object], default: [] }) audit: { at: Date; action: string; by: string; note: string }[];
}
export const PaymentRequestSchema = SchemaFactory.createForClass(PaymentRequest);

/** One buyer's appointment against a BookableService — either paid directly (chargeOneTime) or redeemed against a PackagePurchase. */
@Schema({ timestamps: true })
export class Booking {
  @Prop({ type: String, required: true }) serviceId: string;
  // Set only when this booking was redeemed against a package instead of charged directly.
  @Prop({ type: String, default: null }) packagePurchaseId: string | null;

  @Prop({ type: String, required: true }) sellerId: string;
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, required: true }) buyerId: string;

  @Prop({ type: Date, required: true }) date: Date;
  @Prop({ type: String, required: true }) startTime: string; // "HH:mm"
  @Prop({ type: String, required: true }) endTime: string;   // "HH:mm"
  /** Set when the booking is for seats on a fixed date (a departure) of a service. */
  @Prop({ type: String, default: null, index: true }) departureId: string | null;
  /** Last day of a multi-day departure. */
  @Prop({ type: Date, default: null }) endDate: Date | null;

  @Prop({ type: String, enum: ['in_person', 'virtual', 'customer_address'], required: true })
  locationType: string;

  // Snapshot of the buyer's address — only set for locationType==='customer_address'.
  @Prop({ type: Object, default: null }) serviceAddress: InPersonAddress | null;
  // Seller-provided video-call link — only meaningful for locationType==='virtual'.
  @Prop({ type: String, default: null }) meetingLink: string | null;
  /** The id of the matching event in the seller's Google Calendar (when connected). */
  @Prop({ type: String, default: null }) googleEventId: string | null;

  // The staff member (ServiceProvider) who takes this appointment; null when the service has no staff list.
  @Prop({ type: String, default: null }) providerId: string | null;
  /** Everyone the booking needs when the service takes several staff at once (providerId is the first of them). */
  @Prop({ type: [String], default: [] }) providerIds: string[];
  // The room / equipment this appointment occupies (when the service needs one).
  @Prop({ type: String, default: null }) resourceId: string | null;
  // A tip the customer gave the staff member (recorded by the seller when the visit is done; money never passes through Solvexo).
  @Prop({ type: Number, default: 0, min: 0 }) tipAmount: number;
  // Money already collected by card / still to collect at the appointment (deposit or pay-later).
  @Prop({ type: Number, default: 0 }) amountPaid: number;
  @Prop({ type: Number, default: 0 }) balanceDue: number;

  // Who the client is (for bookings the seller made by phone / walk-in there is no account), a stable key to group their history,
  // what they answered, the extras and head-count they chose, and the booking series (weekly repeats) it belongs to.
  @Prop({ type: String, default: null }) customerName: string | null;
  @Prop({ type: String, default: null }) customerEmail: string | null;
  @Prop({ type: String, default: null }) customerPhone: string | null;
  @Prop({ type: String, default: null }) clientKey: string | null;
  @Prop({ type: [Object], default: [] }) answers: { questionId: string; label: string; answer: string; signedAt?: string }[];
  @Prop({ type: [Object], default: [] }) addons: { id: string; name: string; price: number }[];
  /** What the customer picked from the service's price options, as it was at booking time. */
  /** One block of answers per person, in the order the customer typed them. */
  @Prop({ type: [Object], default: [] }) people: { answers: { questionId: string; label: string; answer: string }[] }[];
  /** What the price rules added or took off the subtotal when this was booked (kept so the price can be explained later). */
  @Prop({ type: [Object], default: [] }) priceAdjustments: { id: string; label: string; amount: number }[];
  @Prop({ type: [Object], default: [] }) priceLines: { optionId: string; name: string; price: number; qty: number }[];
  /** Visits to the customer's address: the area it fell in, the travel fee that was added, and the end of the arrival window. */
  @Prop({ type: String, default: null }) areaName: string | null;
  /** Rentals: the day it comes back, the number of days, how many items, and the refundable deposit (due > held > returned / kept). */
  @Prop({ type: Date, default: null }) rentalEnd: Date | null;
  @Prop({ type: Number, default: 0 }) rentalDays: number;
  @Prop({ type: Number, default: 0 }) rentalUnits: number;
  @Prop({ type: Number, default: 0 }) deposit: number;
  @Prop({ type: String, enum: ['none', 'due', 'held', 'returned', 'kept'], default: 'none' }) depositStatus: string;
  @Prop({ type: Number, default: 0 }) travelFee: number;
  @Prop({ type: String, default: null }) arrivalWindowEnd: string | null;
  /** The job tracker: scheduled > on_the_way > arrived > in_progress > done, who moved it when, before / after photos, the customer's sign-off. */
  @Prop({ type: String, default: null }) jobStatus: string | null;
  @Prop({ type: [Object], default: [] }) jobLog: { status: string; at: Date; by: string }[];
  @Prop({ type: [Object], default: [] }) jobPhotos: { id: string; publicId: string; kind: string; at: Date; by: string }[];
  @Prop({ type: Object, default: null }) signOff: { name: string; at: Date } | null;
  /** The discount code or gift certificate used, and how much it took off (given back when the booking is cancelled). */
  @Prop({ type: String, default: null }) couponId: string | null;
  @Prop({ type: String, default: null }) couponCode: string | null;
  @Prop({ type: Number, default: 0 }) couponDiscount: number;
  /** Rooms the customer took (room type, how many, the extra each added to the price). */
  @Prop({ type: [Object], default: [] }) rooms: { roomTypeId: string; name: string; capacity: number; extra: number; qty: number }[];
  @Prop({ type: Number, default: 1, min: 1 }) partySize: number;
  @Prop({ type: Date, default: null }) policyAcceptedAt: Date | null;
  @Prop({ type: String, default: null }) seriesId: string | null;
  /** Several services booked back to back in one go share a group id. */
  @Prop({ type: String, default: null }) groupId: string | null;
  @Prop({ type: String, enum: ['customer', 'seller'], default: 'customer' }) createdBy: string;
  // true when the amount left to collect is a no-show / late-cancel fee rather than the normal price.
  @Prop({ type: Boolean, default: false }) feeDue: boolean;
  /** While an advance has not arrived the booking is `pending_payment` and holds its seats until this moment. */
  @Prop({ type: Date, default: null }) holdExpiresAt: Date | null;
  /** The real UTC moment the balance is due (null = pay at the appointment). */
  @Prop({ type: Date, default: null }) balanceDueAt: Date | null;
  /** Advance / balance the customer pays by transfer, with receipts. Missing or empty on bookings made before this existed. */
  @Prop({ type: [PaymentRequestSchema], default: [] }) payments: PaymentRequest[];

  // Snapshot of the service's price at booking time; 0 when redeemed against a package.
  @Prop({ type: Number, required: true }) price: number;
  @Prop({ type: String, default: 'USD' }) currency: string;
  @Prop({ type: String, default: null }) paymentProvider: string | null;
  @Prop({ type: String, default: null }) providerChargeId: string | null;
  /** Stripe Checkout session of a rental paid by card (the page is verified against Stripe before the booking is confirmed). */
  @Prop({ type: String, default: null }) rentalSessionId: string | null;
  /** True when the card charge went straight to the seller's own Stripe account (so a refund must reverse that transfer). null = unknown (older bookings). */
  @Prop({ type: Boolean, default: null }) connectRouted: boolean | null;
  @Prop({ type: Number, default: 0 }) refundedAmount: number;
  /** Money the seller must send back to the customer (a cancellation under tiers, when it was paid by transfer). 0 once returned. */
  @Prop({ type: Number, default: 0 }) refundDue: number;
  /** 'refunded' = money returned by card, 'failed' / 'manual' = the seller must return it by hand. */
  @Prop({ type: String, enum: ['refunded', 'failed', 'manual', null], default: null }) refundStatus: string | null;

  @Prop({
    type: String,
    enum: ['pending_payment', 'confirmed', 'completed', 'cancelled_by_buyer', 'cancelled_by_seller', 'no_show'],
    default: 'pending_payment',
  })
  status: string;

  @Prop({ type: String, default: null }) cancellationReason: string | null;
  @Prop({ type: String, default: null }) buyerNote: string | null;

  // Reminder-notification dedupe — set once the "starts in ~24h" reminder fires.
  @Prop({ type: Date, default: null }) reminderSentAt: Date | null;
  /** The optional "thank you + book again" mail was handled for this booking (sent or switched off). */
  @Prop({ type: Date, default: null }) followUpSentAt: Date | null;

  /** True while the booking holds private answers (ID numbers); they are erased after the trip and `sensitiveErasedAt` is set. */
  @Prop({ type: Boolean, default: false }) hasSensitive: boolean;
  @Prop({ type: Date, default: null }) sensitiveErasedAt: Date | null;
  /** The partner who brought this booking (typed code), with the commission rate of that moment. */
  @Prop({ type: String, default: null }) agentId: string | null;
  @Prop({ type: String, default: null }) agentCode: string | null;
  @Prop({ type: Number, default: 0 }) agentCommissionPercent: number;
  /** Set when the seller has paid the agent the commission for this completed booking. */
  @Prop({ type: Date, default: null }) agentPaidAt: Date | null;

  /** What the customer shows at the door (BK-XXXX-XXXX). Made on first save; older bookings get one the first time they are opened. */
  @Prop({ type: String, default: null }) checkInCode: string | null;
  /** Set once, atomically, when the door staff admit the customer. */
  @Prop({ type: Date, default: null }) checkedInAt: Date | null;
  @Prop({ type: String, default: null }) checkedInBy: string | null;
}

export const BookingSchema = SchemaFactory.createForClass(Booking);

BookingSchema.pre('validate', function () {
  const doc: any = this;
  if (doc.isNew && !doc.checkInCode) doc.checkInCode = generateCheckInCode();
});
BookingSchema.index({ storeId: 1, checkInCode: 1 }, { partialFilterExpression: { checkInCode: { $type: 'string' } } });

// Prevents double-booking the same buyer into the same slot — same
// "atomic insert-or-fail beats check-then-create" pattern used by
// Subscription's {customerId,planId} unique index.
BookingSchema.index(
  { buyerId: 1, serviceId: 1, date: 1, startTime: 1 },
  { unique: true, partialFilterExpression: { status: { $in: ['pending_payment', 'confirmed'] } } },
);
BookingSchema.index({ storeId: 1, date: 1, status: 1 });
BookingSchema.index({ storeId: 1, clientKey: 1 });
BookingSchema.index({ seriesId: 1 });
BookingSchema.index({ date: 1 }, { partialFilterExpression: { hasSensitive: true } });
BookingSchema.index({ storeId: 1, agentId: 1, date: 1 }, { partialFilterExpression: { agentId: { $type: 'string' } } });
BookingSchema.index({ serviceId: 1, date: 1, status: 1 });
// The job that releases seats whose advance never arrived, and the seller's "to review" queue.
BookingSchema.index({ holdExpiresAt: 1 }, { partialFilterExpression: { status: 'pending_payment' } });
BookingSchema.index({ storeId: 1, 'payments.status': 1 });
BookingSchema.index({ 'payments.shareToken': 1 }, { partialFilterExpression: { 'payments.shareToken': { $type: 'string' } } });
