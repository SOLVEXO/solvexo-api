/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipStrict } from '../common/store-ownership.util';
import { ProductsService } from './products.service';
import { ProductVariantsService } from '../product-variants/product-variants.service';
import { QUEUE_NAMES, PRODUCT_IMPORT_JOB } from '../queues/queue.constants';
import { assertPriceAllowed } from '../common/staff-import-limits.util';
import { PRODUCT_IMPORT_MAX_BYTES } from './product-bulk-import';

export interface CreateImportJobInput {
  storeId: string;
  sellerId: string;
  createdBy: string;
  csvText: string;
  fileName?: string;
  idempotencyKey?: string | null;
  updateVariant?: boolean;
  addVariant?: boolean;
  canEditPrice?: boolean;
}

/** Public shape of a job row — never leaks the CSV bytes. */
function toSummary(job: any) {
  return {
    jobId: String(job._id),
    status: job.status,
    total: job.total ?? 0,
    processed: job.processed ?? 0,
    created: job.created ?? 0,
    updated: job.updated ?? 0,
    skipped: job.skipped ?? 0,
    failedCount: job.failedCount ?? 0,
    failedRows: job.failedRows ?? null,
    warnings: job.warnings ?? null,
    fileName: job.fileName ?? '',
    error: job.error ?? null,
    createdAt: job.createdAt ?? null,
    updatedAt: job.updatedAt ?? null,
  };
}

/**
 * Background product imports for the Visual Bulk Editor. The heavy lifting is
 * the SAME engine the synchronous CSV import uses (`ProductsService.importProductsCsv`),
 * so validation, dry-run and persistence rules are identical — this service only
 * owns the job lifecycle (create → enqueue → poll → retry).
 */
@Injectable()
export class ImportJobsService {
  private readonly logger = new Logger(ImportJobsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly products: ProductsService,
    private readonly variants: ProductVariantsService,
    @InjectQueue(QUEUE_NAMES.PRODUCT_IMPORT) private readonly queue: Queue,
  ) {}

  private get jobs() { return this.db.repositories.importJobModel; }
  private get stores() { return this.db.repositories.storeModel; }

  async createJob(input: CreateImportJobInput) {
    const { storeId, sellerId } = input;
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);

    const csvText = String(input.csvText ?? '');
    if (!csvText.trim()) throw new BadRequestException('The file is empty. Add at least one product row.');
    if (Buffer.byteLength(csvText, 'utf8') > PRODUCT_IMPORT_MAX_BYTES) {
      throw new BadRequestException('The file is too large (max 10 MB).');
    }

    // Idempotent: the same client key always maps to the same job.
    const key = input.idempotencyKey ? String(input.idempotencyKey).slice(0, 120) : null;
    if (key) {
      const existing: any = await this.jobs.findOne({ storeId, idempotencyKey: key }).lean();
      if (existing) return { success: true, data: toSummary(existing) };
    }

    let created: any;
    try {
      created = await this.jobs.create({
        storeId,
        sellerId,
        createdBy: String(input.createdBy || sellerId),
        fileName: String(input.fileName || 'products.csv').slice(0, 200),
        status: 'queued',
        updateVariant: !!input.updateVariant,
        addVariant: !!input.addVariant,
        canEditPrice: input.canEditPrice !== false,
        idempotencyKey: key,
        csv: csvText,
      });
    } catch (err: any) {
      // A concurrent request with the same key won the race — return that job.
      if (err?.code === 11000 && key) {
        const existing: any = await this.jobs.findOne({ storeId, idempotencyKey: key }).lean();
        if (existing) return { success: true, data: toSummary(existing) };
      }
      throw err;
    }

    await this.enqueue(String(created._id));
    return { success: true, data: toSummary(created) };
  }

  /**
   * Hand the job to the BullMQ worker. If the queue/Redis is unavailable we
   * still run the import in-process (setImmediate) so a Redis outage never
   * blocks a seller's import — the work is idempotent (existing SKUs update),
   * so a rare double-run is harmless.
   */
  private async enqueue(jobId: string) {
    try {
      await this.queue.add(PRODUCT_IMPORT_JOB, { jobId });
    } catch (err: any) {
      this.logger.warn(`Queue unavailable, processing import ${jobId} inline: ${err?.message}`);
      setImmediate(() => {
        void this.processJob(jobId).catch(() => undefined);
      });
    }
  }

  async getJob(storeId: string, sellerId: string, jobId: string) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    if (!/^[a-f\d]{24}$/i.test(jobId)) throw new NotFoundException('Import not found');
    const job: any = await this.jobs.findOne({ _id: jobId, storeId }).lean();
    if (!job) throw new NotFoundException('Import not found');
    return { success: true, data: toSummary(job) };
  }

  async listJobs(storeId: string, sellerId: string, limit: number | string = 20) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    const take = Math.min(50, Math.max(1, parseInt(String(limit), 10) || 20));
    const rows: any[] = await this.jobs.find({ storeId }).sort({ createdAt: -1 }).limit(take).lean();
    return { success: true, data: rows.map(toSummary) };
  }

  /** Re-run a failed job. The CSV stays on the row until the 7-day TTL, so retry needs no re-upload. */
  async retryJob(storeId: string, sellerId: string, jobId: string) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    if (!/^[a-f\d]{24}$/i.test(jobId)) throw new NotFoundException('Import not found');
    const job: any = await this.jobs.findOne({ _id: jobId, storeId }).lean();
    if (!job) throw new NotFoundException('Import not found');
    if (job.status === 'queued' || job.status === 'processing') {
      throw new BadRequestException('This import is already running.');
    }
    const claimed: any = await this.jobs.findOneAndUpdate(
      { _id: jobId, storeId, status: { $in: ['failed', 'done'] } },
      { $set: { status: 'queued', error: null, processed: 0 } },
      { new: true },
    );
    if (!claimed) throw new BadRequestException('This import cannot be retried right now.');
    await this.enqueue(String(claimed._id));
    return { success: true, data: toSummary(claimed) };
  }

  /** Run by `ProductImportProcessor`. Safe to run twice: existing SKUs are updated, not duplicated. */
  async processJob(jobId: string): Promise<void> {
    const job: any = await this.jobs.findById(jobId).select('+csv storeId sellerId createdBy updateVariant addVariant canEditPrice status').lean();
    if (!job) return; // TTL expired — nothing to do
    const csvText = job.csv || '';
    if (!csvText.trim()) {
      await this.jobs.updateOne({ _id: jobId }, { $set: { status: 'failed', error: 'The uploaded file is no longer available. Please upload it again.' } });
      return;
    }

    await this.jobs.updateOne({ _id: jobId }, { $set: { status: 'processing', error: null } });
    try {
      const result: any = await this.products.importProductsCsv(
        job.sellerId,
        job.storeId,
        csvText,
        async (s, productId, variantId, dto: any) => {
          assertPriceAllowed(job.canEditPrice !== false, dto);
          return this.variants.updateVariant(s, productId, variantId, dto);
        },
        (s, productId, dto) => this.variants.addVariant(s, productId, dto),
        // Cost per item is margin data: only the owner's own jobs may set it (a staff member's permission is not stored on the job).
        { canEditCost: String(job.createdBy ?? '') === String(job.sellerId) },
      );

      // `importProductsCsv` returns the shared engine's envelope `{ success, message, data }`.
      const data: any = result?.data ?? result ?? {};
      const failedRows = (data.failed ?? []).map((f: any) => ({ row: f.row, error: f.error, values: f.values }));
      await this.jobs.updateOne({ _id: jobId }, {
        $set: {
          status: 'done',
          total: data.total ?? 0,
          processed: data.total ?? 0,
          created: data.created ?? 0,
          updated: data.updated ?? 0,
          skipped: data.skipped ?? 0,
          failedCount: data.failedCount ?? 0,
          failedRows,
          warnings: data.warnings ?? null,
          error: null,
        },
        $unset: { csv: 1 },
      });
    } catch (error: any) {
      const message = error instanceof BadRequestException ? String(error.message) : 'The import could not be completed. Please try again.';
      await this.jobs.updateOne({ _id: jobId }, { $set: { status: 'failed', error: message } }).catch(() => undefined);
      // A deterministic user error fails the same way on retry — don't let BullMQ burn attempts.
      if (error instanceof BadRequestException) return;
      this.logger.error(`Product import job ${jobId} failed: ${error?.message}`);
      throw error;
    }
  }
}