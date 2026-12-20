/* eslint-disable prettier/prettier */
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { BeforeApplicationShutdown, Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { ActiveMoveJobs, MOVE_LOCK_MS, MOVE_MAX_STALLED, jobWillRetry } from '../common/store-move/move-worker.util';
import { MOVE_WORKER_CONCURRENCY, QUEUE_NAMES, SHOPIFY_INVITES_JOB } from '../queues/queue.constants';
import { ShopifyMigrationService } from './shopify-migration.service';

/** Runs a store's Shopify move off the request. The job carries only the store id; progress lives in Mongo. */
// A short lock: a server killed mid-move (a deploy that did not wait) frees its job after MOVE_LOCK_MS, not 10 minutes.
@Processor(QUEUE_NAMES.SHOPIFY_MIGRATION, { lockDuration: MOVE_LOCK_MS, maxStalledCount: MOVE_MAX_STALLED, concurrency: MOVE_WORKER_CONCURRENCY })
export class ShopifyMigrationProcessor extends WorkerHost implements BeforeApplicationShutdown {
  private readonly logger = new Logger(ShopifyMigrationProcessor.name);
  private readonly active = new ActiveMoveJobs(this.logger, 'Shopify');
  constructor(private readonly svc: ShopifyMigrationService) { super(); }

  async process(job: Job<{ storeId: string; catchUp?: boolean; ordersOnly?: boolean }>): Promise<void> {
    if (job.name === SHOPIFY_INVITES_JOB) return this.svc.runInvites(job.data.storeId);
    await this.active.run(job, () => this.svc.run(job.data.storeId, !!job.data.catchUp, job.id, !!job.data.ordersOnly));
  }

  /** A deploy: hand the moves being worked on back to the queue before the worker closes, so the next server resumes them. */
  async beforeApplicationShutdown() {
    await this.active.releaseAll();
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
    // The run records its own failures; this catches the job dying outside it (stalled too often, killed) so the
    // screen says why instead of "stalled" forever.
    if (job?.name !== SHOPIFY_INVITES_JOB) void this.svc.jobFailed(job?.data?.storeId, job?.id, err.message, jobWillRetry(job, err));
  }
}
