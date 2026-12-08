/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

/** Super Admin → Billing → Bank transfer: Solvexo's receiving account and the PKR price of each plan. One document. */
@Schema({ timestamps: true, collection: 'plan_bank_transfer_settings' })
export class PlanBankTransferSettings {
  @Prop({ type: String, default: 'default', unique: true }) key: string;
  @Prop({ type: Boolean, default: false }) enabled: boolean;
  @Prop({ type: String, default: '' }) accountTitle: string;
  @Prop({ type: String, default: '' }) bankName: string;
  @Prop({ type: String, default: '' }) iban: string;
  @Prop({ type: String, default: '' }) accountNumber: string;
  @Prop({ type: String, default: null }) qrImageUrl: string | null;
  /** Monthly PKR price per platform plan id. A plan with no price here is not offered for bank transfer. */
  @Prop({ type: Object, default: {} }) pricesPKR: Record<string, number>;
  /** Days the plan opens on a receipt that passes the checks, while finance confirms. */
  @Prop({ type: Number, default: 3 }) provisionalDays: number;
  @Prop({ type: String, default: null }) updatedBy: string | null;
}
export type PlanBankTransferSettingsDocument = HydratedDocument<PlanBankTransferSettings>;
export const PlanBankTransferSettingsSchema = SchemaFactory.createForClass(PlanBankTransferSettings);

export const PAYMENT_STATUSES = ['awaiting_receipt', 'provisional', 'in_review', 'approved', 'rejected', 'cancelled'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** One plan payment by bank transfer: the request (amount + reference), the receipt, the checks and finance's decision. */
@Schema({ timestamps: true, collection: 'plan_bank_payments' })
export class PlanBankPayment {
  @Prop({ type: String, required: true, index: true }) storeId: string;
  @Prop({ type: String, required: true }) sellerId: string;
  @Prop({ type: String, required: true }) platformPlanId: string;
  @Prop({ type: String, default: '' }) planName: string;
  @Prop({ type: Number, required: true }) amountPKR: number;
  /** The plan's USD price at request time: what the invoice records (the books convert it at the day's rate). */
  @Prop({ type: Number, required: true }) amountUSD: number;
  /** Set when this payment is at the plan's intro price: which intro month it pays for, and the full price it stands in for. */
  @Prop({ type: Object, default: null }) intro: { month: number; of: number; fullPKR: number; fullUSD: number } | null;
  @Prop({ type: String, required: true, unique: true }) reference: string;
  @Prop({ type: String, enum: PAYMENT_STATUSES, default: 'awaiting_receipt', index: true }) status: PaymentStatus;
  @Prop({ type: Object, default: null }) receipt: { publicId: string; resourceType: string; mimeType: string; fileName: string } | null;
  /** What was used for the checks: read by the AI when it could, else what the seller typed. */
  @Prop({ type: Object, default: null }) reading: { amountPKR: number | null; transactionId: string | null; paidAt: string | null; toAccountHint: string | null; reference: string | null } | null;
  @Prop({ type: Boolean, default: false }) readByAi: boolean;
  /** What the seller typed (kept to compare with the AI reading). */
  @Prop({ type: Object, default: null }) typed: { transactionId?: string | null; amountPKR?: number | null; paidAt?: string | null } | null;
  @Prop({ type: [Object], default: [] }) problems: { code: string; message: string; blocking: boolean }[];
  /** Normalised transaction id: a transaction can pay for one plan period only. Cleared on reject/cancel. */
  @Prop({ type: String, default: null }) txnKey: string | null;
  @Prop({ type: Date, default: null }) submittedAt: Date | null;
  @Prop({ type: Date, default: null }) provisionalUntil: Date | null;
  /** The plan month an approval adds starts here (after the period already paid, when the store renews early). */
  @Prop({ type: Date, default: null }) periodStart: Date | null;
  /** The subscription before the provisional grant, put back when finance rejects the payment. */
  @Prop({ type: Object, default: null }) snapshot: Record<string, unknown> | null;
  @Prop({ type: Object, default: null }) decidedBy: { id: string; name: string | null } | null;
  @Prop({ type: Date, default: null }) decidedAt: Date | null;
  @Prop({ type: String, default: null }) rejectReason: string | null;
  @Prop({ type: String, default: null }) invoiceId: string | null;
  @Prop({ type: Date, default: null }) paidUpTo: Date | null;
}
export type PlanBankPaymentDocument = HydratedDocument<PlanBankPayment>;
export const PlanBankPaymentSchema = SchemaFactory.createForClass(PlanBankPayment);
// txnKey is cleared when a payment is rejected or cancelled, so only live payments hold one (a plain $type filter works on every MongoDB).
PlanBankPaymentSchema.index({ txnKey: 1 }, { unique: true, partialFilterExpression: { txnKey: { $type: 'string' } } });
PlanBankPaymentSchema.index({ status: 1, createdAt: -1 });

/** One renewal reminder sent (7 or 2 days before the paid period ends), so each goes once. */
@Schema({ timestamps: true, collection: 'plan_bank_reminders' })
export class PlanBankReminder {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, required: true }) periodEnd: string; // YYYY-MM-DD
  @Prop({ type: Number, required: true }) daysBefore: number;
}
export const PlanBankReminderSchema = SchemaFactory.createForClass(PlanBankReminder);
PlanBankReminderSchema.index({ storeId: 1, periodEnd: 1, daysBefore: 1 }, { unique: true });
