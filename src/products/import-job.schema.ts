import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type ImportJobDocument = HydratedDocument<ImportJob>;

/** One failed row, kept so the seller can fix and retry without re-uploading. */
export interface ImportJobFailedRow {
  row: number;
  error: string;
  values?: Record<string, string>;
}

/**
 * One background product import (the Visual Bulk Editor's "Import" action).
 * The upload returns at once with a jobId; the editor polls this document for
 * progress and the final counts. The CSV text lives on the job row (Mongo, not
 * Redis) so a worker restart/redeploy mid-import can pick the same job back up,
 * exactly like `ThemeImportJob.archive`.
 *
 * Re-running the import is safe: rows go through the same
 * `addPhysicalProduct` / `editProduct` paths as the synchronous CSV import, and
 * an existing SKU is updated (never duplicated).
 */
@Schema({ timestamps: true })
export class ImportJob {
  @Prop({ required: true, index: true }) storeId: string;
  /** Acting seller id used for the ownership check (staff resolves to its seller). */
  @Prop({ required: true }) sellerId: string;
  /** The staff/seller user id who started the job (audit / history). */
  @Prop({ required: true }) createdBy: string;

  @Prop({ type: String, enum: ['queued', 'processing', 'done', 'failed'], default: 'queued' })
  status: 'queued' | 'processing' | 'done' | 'failed';

  @Prop({ type: Number, default: 0 }) total: number;
  @Prop({ type: Number, default: 0 }) processed: number;
  @Prop({ type: Number, default: 0 }) created: number;
  @Prop({ type: Number, default: 0 }) updated: number;
  @Prop({ type: Number, default: 0 }) skipped: number;
  @Prop({ type: Number, default: 0 }) failedCount: number;
  /** Capped list of failed rows (row number + message + the row's values). */
  @Prop({ type: [Object], default: null }) failedRows: ImportJobFailedRow[] | null;
  /** Non-blocking problems the seller should review (e.g. broken image link). */
  @Prop({ type: [String], default: null }) warnings: string[] | null;

  @Prop({ type: String, default: '' }) fileName: string;
  @Prop({ type: String, default: null }) error: string | null;

  /** Options forwarded to the shared import engine. */
  @Prop({ type: Boolean, default: false }) updateVariant: boolean;
  @Prop({ type: Boolean, default: false }) addVariant: boolean;
  /** Whether whoever uploaded the file may change prices of existing products. */
  @Prop({ type: Boolean, default: true }) canEditPrice: boolean;

  /**
   * Client-supplied key so a retried/double-clicked upload maps to the SAME job
   * instead of starting a second one. Unique per store when present.
   */
  @Prop({ type: String, default: null }) idempotencyKey: string | null;

  /** Raw CSV text (UTF-8). `select: false` keeps it out of every status read. */
  @Prop({ type: String, select: false }) csv?: string;

  createdAt?: Date;
  updatedAt?: Date;
}

export const ImportJobSchema = SchemaFactory.createForClass(ImportJob);
ImportJobSchema.index({ storeId: 1, createdAt: -1 });
ImportJobSchema.index(
  { storeId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);
// Keep history for a week; a job's own retry window is far shorter.
ImportJobSchema.index({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 3600 });