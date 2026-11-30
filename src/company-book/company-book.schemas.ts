/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

/** Solvexo's own books (PKR, amounts in paisa). Collections are prefixed `book_` and never mix with sellers' books. */

export type BookAccountDocument = BookAccountRow & Document;
@Schema({ timestamps: true, collection: 'book_accounts' })
export class BookAccountRow {
  @Prop({ type: String, required: true, unique: true }) key: string;
  @Prop({ type: String, required: true, unique: true }) code: string;
  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, enum: ['asset', 'liability', 'equity', 'income', 'expense'], required: true }) type: string;
  @Prop({ type: String, default: '' }) group: string;
  @Prop({ type: Boolean, default: false }) system: boolean;
  @Prop({ type: Boolean, default: false }) archived: boolean;
}
export const BookAccountSchema = SchemaFactory.createForClass(BookAccountRow);

@Schema({ _id: false })
export class BookLine {
  @Prop({ type: String, required: true }) accountKey: string;
  @Prop({ type: Number, default: 0 }) debitMinor: number;
  @Prop({ type: Number, default: 0 }) creditMinor: number;
  @Prop({ type: String, default: '' }) memo: string;
  /** Who the line is about: a store (subscriber) on receivables and revenue, a staff member on payroll lines. */
  @Prop({ type: String, default: null }) partyId: string | null;
}
const BookLineSchema = SchemaFactory.createForClass(BookLine);

export type BookEntryDocument = BookEntry & Document;
@Schema({ timestamps: true, collection: 'book_entries' })
export class BookEntry {
  @Prop({ type: Number, required: true, unique: true }) seq: number;
  @Prop({ type: Date, required: true, index: true }) date: Date;
  @Prop({ type: String, enum: ['auto', 'manual', 'opening', 'reversal'], required: true }) kind: string;
  @Prop({ type: String, required: true, index: true }) sourceType: string;
  @Prop({ type: String, default: '' }) sourceId: string;
  /** Idempotency: posting the same thing twice is a no-op. */
  @Prop({ type: String, required: true, unique: true }) sourceKey: string;
  @Prop({ type: String, default: '' }) reference: string;
  @Prop({ type: String, default: '' }) memo: string;
  @Prop({ type: [BookLineSchema], default: [] }) lines: BookLine[];
  @Prop({ type: Number, default: 0 }) totalMinor: number;
  @Prop({ type: String, default: null }) reversesEntryId: string | null;
  @Prop({ type: String, default: null }) reversedByEntryId: string | null;
  /** The record's own date when its month was already locked (the entry is dated into the first open month). */
  @Prop({ type: Date, default: null }) originalDate: Date | null;
  @Prop({ type: String, default: '' }) actorId: string;
}
export const BookEntrySchema = SchemaFactory.createForClass(BookEntry);
BookEntrySchema.index({ 'lines.accountKey': 1, date: 1 });
BookEntrySchema.index({ 'lines.partyId': 1, date: 1 });

export type BookSettingsDocument = BookSettings & Document;
@Schema({ timestamps: true, collection: 'book_settings' })
export class BookSettings {
  @Prop({ type: String, default: 'solvexo', unique: true }) key: string;
  /** First day the books cover (YYYY-MM-DD); nothing earlier is posted. */
  @Prop({ type: String, default: null }) goLiveDate: string | null;
  /** Months up to and including this one (YYYY-MM) are closed: nothing new is dated into them. */
  @Prop({ type: String, default: null }) lockedThrough: string | null;
  @Prop({ type: Number, default: 0 }) entrySeq: number;
  @Prop({ type: Date, default: null }) lastSyncAt: Date | null;
  @Prop({ type: MongooseSchema.Types.Mixed, default: null }) lastSync: Record<string, unknown> | null;
  @Prop({ type: String, default: null }) setupByAdminId: string | null;
}
export const BookSettingsSchema = SchemaFactory.createForClass(BookSettings);

export type BookExpenseDocument = BookExpense & Document;
@Schema({ timestamps: true, collection: 'book_expenses' })
export class BookExpense {
  @Prop({ type: String, required: true }) date: string;
  @Prop({ type: String, required: true }) accountKey: string;
  @Prop({ type: Number, required: true }) amountPKR: number;
  /** cash, bank, wallet, gateway_clearing or payables (on credit). */
  @Prop({ type: String, required: true }) paidFrom: string;
  @Prop({ type: String, default: null }) vendor: string | null;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, default: null }) receiptUrl: string | null;
  @Prop({ type: String, default: null }) entryId: string | null;
  @Prop({ type: Boolean, default: false }) voided: boolean;
  @Prop({ type: String, required: true }) createdByAdminId: string;
}
export const BookExpenseSchema = SchemaFactory.createForClass(BookExpense);

export type BookAssetDocument = BookAsset & Document;
@Schema({ timestamps: true, collection: 'book_assets' })
export class BookAsset {
  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, default: null }) category: string | null;
  @Prop({ type: String, required: true }) purchaseDate: string;
  @Prop({ type: Number, required: true }) costPKR: number;
  @Prop({ type: Number, default: 0 }) salvagePKR: number;
  @Prop({ type: Number, required: true }) usefulLifeMonths: number;
  @Prop({ type: String, required: true }) paidFrom: string;
  @Prop({ type: String, default: null }) disposedOn: string | null;
  @Prop({ type: Number, default: null }) disposalProceedsPKR: number | null;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, required: true }) createdByAdminId: string;
}
export const BookAssetSchema = SchemaFactory.createForClass(BookAsset);
