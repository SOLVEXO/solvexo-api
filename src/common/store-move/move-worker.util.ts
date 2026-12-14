/* eslint-disable prettier/prettier */
/**
 * What the move workers (WooCommerce, Shopify) share about a deploy: the server gets SIGTERM and is killed a couple of
 * seconds later. Without this, the job it was working on stays locked until the lock runs out and the move screen
 * shows a stall; with it, the job is handed back to the queue at once and the next server picks it up where it stopped.
 */
import { Logger } from '@nestjs/common';
import { Job, WaitingError } from 'bullmq';
import { MoveInterruptedError, setMoveShutdown } from './store-move.util';

/** Lock a move worker holds on its job; renewed every half of it. A killed server's job is free again after this. */
export const MOVE_LOCK_MS = 2 * 60_000;
/** How many times a job may be found stalled (a server killed mid-move) before BullMQ gives it up; deploys come in pairs. */
export const MOVE_MAX_STALLED = 5;
/** How long the shutdown hook gives running moves to stop at their next record before handing their jobs back anyway. */
export const MOVE_SHUTDOWN_GRACE_MS = 1500;

export class ActiveMoveJobs {
  private readonly jobs = new Map<string, { job: Job; handedBack: boolean }>();
  constructor(private readonly log: Logger, private readonly label: string) {}

  track(job: Job) { if (job.id) this.jobs.set(job.id, { job, handedBack: false }); }
  untrack(job: Job) { if (job.id) this.jobs.delete(job.id); }
  wasHandedBack(job: Job) { return !!(job.id && this.jobs.get(job.id)?.handedBack); }

  /** Puts the job back in the queue (once) so another server takes it; the caller then throws WaitingError. */
  async handBack(job: Job): Promise<void> {
    const entry = job.id ? this.jobs.get(job.id) : undefined;
    if (!entry || entry.handedBack) return;
    entry.handedBack = true;
    try {
      await job.moveToWait(job.token);
      this.log.warn(`${this.label} move job ${job.id} handed back to the queue for store ${job.data?.storeId}: this server is shutting down`);
    } catch (e: unknown) {
      this.log.error(`${this.label} move job ${job.id} could not be handed back: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The worker's `process`: a run the shutdown interrupted hands its job back and tells BullMQ not to count it as done or failed. */
  async run(job: Job, fn: () => Promise<void>): Promise<void> {
    this.track(job);
    try {
      await fn();
      if (this.wasHandedBack(job)) throw new WaitingError();
    } catch (e: unknown) {
      if (e instanceof MoveInterruptedError) { await this.handBack(job); throw new WaitingError(); }
      throw e;
    } finally {
      this.untrack(job);
    }
  }

  /** The shutdown hook: runs stop at their next record; whatever is still running after the grace is handed back anyway. */
  async releaseAll(graceMs = MOVE_SHUTDOWN_GRACE_MS): Promise<void> {
    if (!this.jobs.size) return;
    setMoveShutdown(true);
    const until = Date.now() + graceMs;
    while (this.jobs.size && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    await Promise.all([...this.jobs.values()].map((e) => this.handBack(e.job)));
  }
}

/** Whether BullMQ will run this failed job again on its own (then the move resumes; nothing to record). */
export function jobWillRetry(job: Job | undefined, err: Error): boolean {
  if (!job) return false;
  if (/stalled more than/i.test(err.message)) return false; // given up by the stalled check: final
  return (job.attemptsMade ?? 0) < (job.opts?.attempts ?? 1);
}
