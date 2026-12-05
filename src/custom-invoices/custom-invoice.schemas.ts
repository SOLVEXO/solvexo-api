/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

/**
 * Custom invoices: Solvexo billing a seller (or an outside client) for extra services beyond the plan — setup, design,
 * migration, consulting… Stripe-style: draft → open (numbered, sent) → paid / void / uncollectible.
 */

export const INVOICE_CURRENCIES = ['USD', 'PKR'] as const;
export type InvoiceCurrency = (typeof INVOICE_CURRENCIES)[number];

export const INVOICE_STATUSES = ['draft', 'open', 'paid', 'void', 'uncollectible'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

/** Someone Solvexo bills: a Solvexo store (seller) or an outside client. */
@Schema({ timestamps: true, collection: 'custom_invoice_clients' })
export class CustomInvoiceClient {
  @Prop({ type: String, enum: ['store', 'external'], required: true }) kind: 'store' | 'external';
  @Prop({ type: String, default: null, index: true }) storeId: string | null;
  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, default: '' }) company: string;
  @Prop({ type: String, required: true }) email: string;
  @Prop({ type: [String], default: [] }) cc: string[];
  @Prop({ type: String, default: '' }) phone: string;
  @Prop({ type: [String], default: [] }) address: string[];
  @Prop({ type: String, default: '' }) country: string; // ISO-2
  @Prop({ type: String, default: '' }) taxId: string;
  @Prop({ type: String, default: 'USD' }) currency: string;
  @Prop({ type: String, default: '' }) notes: string;
  @Prop({ type: Boolean, default: false, index: true }) archived: boolean;
}
export type CustomInvoiceClientDocument = HydratedDocument<CustomInvoiceClient>;
export const CustomInvoiceClientSchema = SchemaFactory.createForClass(CustomInvoiceClient);
CustomInvoiceClientSchema.index({ storeId: 1 }, { unique: true, partialFilterExpression: { storeId: { $type: 'string' }, archived: false } });

/** A saved service (product) with a price in each currency, to add to invoices in one click. */
@Schema({ timestamps: true, collection: 'custom_invoice_items' })
export class CustomInvoiceItem {
  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, default: '' }) description: string;
  @Prop({ type: Number, default: null }) priceUSD: number | null;
  @Prop({ type: Number, default: null }) pricePKR: number | null;
  @Prop({ type: String, default: '' }) unitLabel: string; // e.g. "hour", "page"
  @Prop({ type: Boolean, default: true }) taxable: boolean;
  @Prop({ type: Boolean, default: false, index: true }) archived: boolean;
}
export type CustomInvoiceItemDocument = HydratedDocument<CustomInvoiceItem>;
export const CustomInvoiceItemSchema = SchemaFactory.createForClass(CustomInvoiceItem);

export interface InvoiceLineInput { itemId?: string | null; description: string; details?: string; quantity: number; unitAmount: number; discountPercent?: number; taxable?: boolean; unitLabel?: string }
export interface InvoiceLine extends Required<Omit<InvoiceLineInput, 'itemId'>> { itemId: string | null; amount: number }
export interface InvoiceDiscount { type: 'percent' | 'amount'; value: number }
export interface ClientSnapshot { kind: 'store' | 'external'; storeId: string | null; name: string; company: string; email: string; cc: string[]; phone: string; address: string[]; country: string; taxId: string }
export interface PaymentMethods { card: boolean; bankTransfer: boolean }
export interface InvoiceEvent { type: string; at: Date; by?: string | null; note?: string | null }

@Schema({ timestamps: true, collection: 'custom_invoices' })
export class CustomInvoice {
  @Prop({ type: String, enum: INVOICE_STATUSES, default: 'draft', index: true }) status: InvoiceStatus;
  /** Given at finalize (drafts have none), e.g. CINV-202612-000014. */
  @Prop({ type: String, default: null }) number: string | null;
  @Prop({ type: String, required: true, index: true }) clientId: string;
  /** The client as billed: copied at finalize so later edits to the client never change a sent invoice. */
  @Prop({ type: Object, required: true }) client: ClientSnapshot;
  @Prop({ type: String, enum: INVOICE_CURRENCIES, required: true }) currency: InvoiceCurrency;
  @Prop({ type: [Object], default: [] }) lines: InvoiceLine[];
  @Prop({ type: Object, default: null }) discount: InvoiceDiscount | null;
  @Prop({ type: Number, default: 0 }) taxRatePercent: number;
  @Prop({ type: String, default: '' }) taxLabel: string;
  // Totals in major units, rounded to the currency (PKR whole rupees, USD cents).
  @Prop({ type: Number, default: 0 }) subtotal: number;
  @Prop({ type: Number, default: 0 }) discountAmount: number;
  @Prop({ type: Number, default: 0 }) taxAmount: number;
  @Prop({ type: Number, default: 0 }) total: number;
  @Prop({ type: Date, default: null }) issueDate: Date | null;
  @Prop({ type: Number, default: 14 }) daysUntilDue: number;
  @Prop({ type: Date, default: null }) dueDate: Date | null;
  @Prop({ type: String, default: '' }) memo: string; // shown to the client above the items
  @Prop({ type: String, default: '' }) footer: string; // shown at the bottom
  @Prop({ type: [Object], default: [] }) customFields: { name: string; value: string }[];
  @Prop({ type: String, default: '' }) internalNote: string; // never shown to the client
  @Prop({ type: Object, default: { card: true, bankTransfer: false } }) paymentMethods: PaymentMethods;
  @Prop({ type: String, default: null }) publicToken: string | null;
  @Prop({ type: String, default: null }) scheduleId: string | null;
  /** The schedule run this invoice was made for (a schedule makes one invoice per run). */
  @Prop({ type: String, default: null }) runKey: string | null;
  @Prop({ type: Date, default: null }) finalizedAt: Date | null;
  @Prop({ type: Date, default: null }) sentAt: Date | null;
  @Prop({ type: Date, default: null }) viewedAt: Date | null;
  @Prop({ type: Date, default: null }) paidAt: Date | null;
  @Prop({ type: Date, default: null }) voidedAt: Date | null;
  @Prop({ type: Date, default: null }) uncollectibleAt: Date | null;
  /** How it was paid: card | bank_transfer | cash | other. */
  @Prop({ type: String, default: null }) paymentMethodType: string | null;
  @Prop({ type: String, default: null }) paymentReference: string | null;
  @Prop({ type: String, default: null }) stripePaymentIntentId: string | null;
  /** A bank-transfer receipt the client uploaded, waiting for finance (or decided). */
  @Prop({ type: Object, default: null }) bankPayment: {
    status: 'in_review' | 'approved' | 'rejected';
    receipt: { publicId: string; resourceType: string; mimeType: string; fileName: string };
    reading: Record<string, unknown> | null; readByAi: boolean; typed: Record<string, unknown> | null;
    problems: { code: string; message: string; blocking: boolean }[]; txnKey: string | null;
    submittedAt: Date; decidedAt?: Date | null; decidedBy?: { id: string; name: string | null } | null; rejectReason?: string | null;
  } | null;
  @Prop({ type: [String], default: [] }) remindersSent: string[];
  @Prop({ type: [Object], default: [] }) events: InvoiceEvent[];
  @Prop({ type: String, default: null }) createdBy: string | null;
}
export type CustomInvoiceDocument = HydratedDocument<CustomInvoice>;
export const CustomInvoiceSchema = SchemaFactory.createForClass(CustomInvoice);
CustomInvoiceSchema.index({ number: 1 }, { unique: true, partialFilterExpression: { number: { $type: 'string' } } });
CustomInvoiceSchema.index({ publicToken: 1 }, { unique: true, partialFilterExpression: { publicToken: { $type: 'string' } } });
CustomInvoiceSchema.index({ scheduleId: 1, runKey: 1 }, { unique: true, partialFilterExpression: { runKey: { $type: 'string' } } });
CustomInvoiceSchema.index({ 'client.storeId': 1, status: 1 });
CustomInvoiceSchema.index({ 'bankPayment.txnKey': 1 }, { unique: true, partialFilterExpression: { 'bankPayment.txnKey': { $type: 'string' } } });
CustomInvoiceSchema.index({ status: 1, createdAt: -1 });

export const SCHEDULE_INTERVALS = ['month', 'quarter', 'year'] as const;
export type ScheduleInterval = (typeof SCHEDULE_INTERVALS)[number];

/** A recurring invoice: the same invoice made (and optionally sent) every month / quarter / year. */
@Schema({ timestamps: true, collection: 'custom_invoice_schedules' })
export class CustomInvoiceSchedule {
  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, required: true, index: true }) clientId: string;
  @Prop({ type: String, enum: INVOICE_CURRENCIES, required: true }) currency: InvoiceCurrency;
  @Prop({ type: [Object], default: [] }) lines: InvoiceLine[];
  @Prop({ type: Object, default: null }) discount: InvoiceDiscount | null;
  @Prop({ type: Number, default: 0 }) taxRatePercent: number;
  @Prop({ type: String, default: '' }) taxLabel: string;
  @Prop({ type: Number, default: 14 }) daysUntilDue: number;
  @Prop({ type: String, default: '' }) memo: string;
  @Prop({ type: String, default: '' }) footer: string;
  @Prop({ type: [Object], default: [] }) customFields: { name: string; value: string }[];
  @Prop({ type: Object, default: { card: true, bankTransfer: false } }) paymentMethods: PaymentMethods;
  @Prop({ type: String, enum: SCHEDULE_INTERVALS, required: true }) interval: ScheduleInterval;
  @Prop({ type: Date, required: true }) startDate: Date;
  @Prop({ type: Date, default: null, index: true }) nextRunAt: Date | null;
  /** Stop after this many invoices (null = until stopped). */
  @Prop({ type: Number, default: null }) endAfterCount: number | null;
  @Prop({ type: Number, default: 0 }) runCount: number;
  @Prop({ type: Boolean, default: true }) autoSend: boolean;
  @Prop({ type: String, enum: ['active', 'paused', 'ended'], default: 'active', index: true }) status: 'active' | 'paused' | 'ended';
  @Prop({ type: String, default: null }) lastInvoiceId: string | null;
  @Prop({ type: String, default: null }) lastError: string | null;
  @Prop({ type: String, default: null }) createdBy: string | null;
}
export type CustomInvoiceScheduleDocument = HydratedDocument<CustomInvoiceSchedule>;
export const CustomInvoiceScheduleSchema = SchemaFactory.createForClass(CustomInvoiceSchedule);

/** Super Admin → Billing → Invoices → Settings: how invoices look and the defaults for new ones. One document. */
@Schema({ timestamps: true, collection: 'custom_invoice_settings' })
export class CustomInvoiceSettings {
  @Prop({ type: String, default: 'default', unique: true }) key: string;
  @Prop({ type: String, default: 'CINV' }) prefix: string;
  @Prop({ type: String, default: '#D97757' }) accent: string;
  @Prop({ type: String, default: null }) logoUrl: string | null;
  @Prop({ type: String, default: '' }) supportEmail: string;
  @Prop({ type: String, default: '' }) supportPhone: string;
  @Prop({ type: String, default: '' }) website: string;
  @Prop({ type: Number, default: 14 }) daysUntilDue: number;
  @Prop({ type: String, default: '' }) defaultMemo: string;
  @Prop({ type: String, default: '' }) defaultFooter: string;
  /** Bank account for PKR invoices. Blank → the company account under Finance → Payment details. */
  @Prop({ type: String, default: '' }) accountTitle: string;
  @Prop({ type: String, default: '' }) bankName: string;
  @Prop({ type: String, default: '' }) iban: string;
  @Prop({ type: String, default: '' }) accountNumber: string;
  @Prop({ type: String, default: null }) qrImageUrl: string | null;
  /** Reminder emails for unpaid invoices: 3 days before due, on the due date, 7 days after. */
  @Prop({ type: Boolean, default: true }) reminders: boolean;
  @Prop({ type: String, default: null }) updatedBy: string | null;
}
export type CustomInvoiceSettingsDocument = HydratedDocument<CustomInvoiceSettings>;
export const CustomInvoiceSettingsSchema = SchemaFactory.createForClass(CustomInvoiceSettings);
