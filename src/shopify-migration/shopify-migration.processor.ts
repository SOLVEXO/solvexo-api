/* eslint-disable prettier/prettier */
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { MOVE_WORKER_CONCURRENCY, QUEUE_NAMES, SHOPIFY_INVITES_JOB } from '../queues/queue.constants';
import { ShopifyMigrationService } from './shopify-migration.service';

/** Runs a store's Shopify move off the request. The job carries only the store id; progress lives in Mongo. */
@Processor(QUEUE_NAMES.SHOPIFY_MIGRATION, { lockDuration: 10 * 60_000, concurrency: MOVE_WORKER_CONCURRENCY })
export class ShopifyMigrationProcessor extends WorkerHost {
  private readonly logger = new Logger(ShopifyMigrationProcessor.name);
  constructor(private readonly svc: ShopifyMigrationService) { super(); }

  async process(job: Job<{ storeId: string; catchUp?: boolean }>): Promise<void> {
    if (job.name === SHOPIFY_INVITES_JOB) return this.svc.runInvites(job.data.storeId);
    await this.svc.run(job.data.storeId, !!job.data.catchUp, job.id);
  }

  @OnWorkerEvent('ready')
  onReady() {
    this.logger.warn(`Shopify move worker is listening for moves`);
  }

  // Logged as warnings (production prints only warnings and errors) so a move that sits queued can be told apart from one the worker took and is working on.
  @OnWorkerEvent('active')
  onActive(job: Job<{ storeId: string }>) {
    this.logger.warn(`Shopify move job ${job.id} (${job.name}) taken for store ${job.data?.storeId}`);
  }

  @OnWorkerEvent('completed')
  onCompleted(job: Job<{ storeId: string }>) {
    this.logger.warn(`Shopify move job ${job.id} (${job.name}) finished for store ${job.data?.storeId}`);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, err: Error) {
    this.logger.error(`Shopify move job ${job?.id} failed: ${err.message}`);
  }
}
