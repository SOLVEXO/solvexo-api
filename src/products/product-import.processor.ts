/* eslint-disable prettier/prettier */
import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { QUEUE_NAMES } from '../queues/queue.constants';
import { ImportJobsService } from './import-jobs.service';

/**
 * Runs a product import on a BullMQ worker instead of inside the HTTP request.
 * The job only carries `{ jobId }` — the CSV text lives on `ImportJob.csv` in
 * Mongo — so a deploy or crash mid-import does not lose the work: Redis still
 * holds the queued job and whichever process picks it up next reads the same
 * CSV back out and finishes it (see `ImportJobsService.processJob`).
 */
@Processor(QUEUE_NAMES.PRODUCT_IMPORT)
export class ProductImportProcessor extends WorkerHost {
  private readonly logger = new Logger(ProductImportProcessor.name);

  constructor(private readonly importJobs: ImportJobsService) {
    super();
  }

  async process(job: Job<{ jobId: string }>): Promise<void> {
    await this.importJobs.processJob(job.data.jobId);
  }

  @OnWorkerEvent('failed')
  async handleFailed(job: Job<{ jobId: string }> | undefined, err: Error) {
    this.logger.error(`Product import job ${job?.id} failed after ${job?.attemptsMade ?? '?'} attempts: ${err.message}`);
  }
}