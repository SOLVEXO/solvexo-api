/* eslint-disable prettier/prettier */
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { QUEUE_NAMES, WOO_INVITES_JOB } from '../queues/queue.constants';
import { WooMigrationService } from './woo-migration.service';

/** Runs a store's WooCommerce move off the request. The job carries only the store id; progress lives in Mongo. */
@Processor(QUEUE_NAMES.WOO_MIGRATION, { lockDuration: 10 * 60_000 })
export class WooMigrationProcessor extends WorkerHost {
  private readonly logger = new Logger(WooMigrationProcessor.name);
  constructor(private readonly svc: WooMigrationService) { super(); }

  async process(job: Job<{ storeId: string; catchUp?: boolean }>): Promise<void> {
    if (job.name === WOO_INVITES_JOB) return this.svc.runInvites(job.data.storeId);
    await this.svc.run(job.data.storeId, !!job.data.catchUp);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, err: Error) {
    this.logger.error(`WooCommerce move job ${job?.id} failed: ${err.message}`);
  }
}
