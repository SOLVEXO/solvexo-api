import { Global, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { QUEUE_NAMES } from './queue.constants';

/**
 * Central BullMQ wiring — one Redis connection, shared by every named queue.
 * `@Global()` so any module can `@InjectQueue(QUEUE_NAMES.X)` without
 * re-importing this module everywhere (same pattern as SubscriptionsModule).
 *
 * Why queues at all: Stripe expects a webhook response within ~10s or it
 * retries the delivery. Doing the real DB work (transactional subscription
 * update + seller payout credit + notification) synchronously inside the
 * webhook request risks a timeout under load, which would cause Stripe to
 * redeliver a webhook whose side effects may have partially completed.
 * Instead the controller only verifies + persists the raw event, enqueues a
 * job, and returns 200 immediately; a worker processes it with BullMQ's
 * built-in exponential-backoff retry — and a `failed` listener demotes
 * exhausted jobs into a queryable dead-letter record (see
 * `WebhookEvent.status = 'failed'`) instead of silently vanishing.
 */
@Global()
@Module({
  imports: [
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        connection: {
          url: config.get<string>('REDIS_URL') || 'redis://localhost:6379',
          maxRetriesPerRequest: null, // required by BullMQ's blocking connections
        },
      }),
    }),
    BullModule.registerQueue(
      {
        name: QUEUE_NAMES.STRIPE_WEBHOOKS,
        defaultJobOptions: {
          attempts: 6,
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: { count: 1000 },
          removeOnFail: false, // keep failed jobs visible for the dead-letter view
        },
      },
      {
        name: QUEUE_NAMES.SUBSCRIPTION_EMAILS,
        defaultJobOptions: {
          attempts: 4,
          backoff: { type: 'exponential', delay: 10_000 },
          removeOnComplete: { count: 5000 },
          removeOnFail: { count: 5000 },
        },
      },
      {
        // Hourly membership run (renewals, dunning, Stripe cut-off). A failed run is retried; the work itself is idempotent.
        name: QUEUE_NAMES.MEMBERSHIP_BILLING,
        defaultJobOptions: {
          attempts: 4,
          backoff: { type: 'exponential', delay: 30_000 },
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 500 },
        },
      },
      {
        // Building a full multi-store, chunked product sitemap can be slow —
        // triggered by cron + manual admin/seller "regenerate" action.
        name: QUEUE_NAMES.SEO_SITEMAP,
        defaultJobOptions: {
          attempts: 3,
          backoff: { type: 'exponential', delay: 15_000 },
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 500 },
        },
      },
      {
        // Audit runs call external PSI/CWV APIs with real latency.
        name: QUEUE_NAMES.SEO_AUDIT,
        defaultJobOptions: {
          attempts: 3,
          backoff: { type: 'exponential', delay: 10_000 },
          removeOnComplete: { count: 1000 },
          removeOnFail: { count: 1000 },
        },
      },
      {
        // AI generation is credit-metered per item — its own queue so retry/
        // backoff tuning doesn't have to compromise between "cheap audit
        // check" and "costs real AI-credit-wallet money" semantics.
        name: QUEUE_NAMES.SEO_AI,
        defaultJobOptions: {
          attempts: 2, // don't retry a credit-consuming call many times on failure
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: { count: 1000 },
          removeOnFail: { count: 1000 },
        },
      },
      {
        // Push/email dispatch for the Notifications module — kept off the request
        // path so a slow FCM/SMTP call never blocks the order/message/etc. flow
        // that triggered the notification.
        name: QUEUE_NAMES.NOTIFICATIONS,
        defaultJobOptions: {
          attempts: 4,
          backoff: { type: 'exponential', delay: 10_000 },
          removeOnComplete: { count: 5000 },
          removeOnFail: { count: 5000 },
        },
      },
      {
        // One job per recipient for a seller's Email Campaigns blast — see
        // EmailCampaignsProcessor. A slower backoff than transactional email
        // (SUBSCRIPTION_EMAILS) since a bulk blast has no urgency deadline,
        // only eventual delivery.
        name: QUEUE_NAMES.EMAIL_CAMPAIGNS,
        defaultJobOptions: {
          attempts: 4,
          backoff: { type: 'exponential', delay: 15_000 },
          removeOnComplete: { count: 5000 },
          removeOnFail: { count: 5000 },
        },
      },
      {
        // One job per recipient of a Solvexo-admin broadcast to the platform
        // newsletter list — see NewsletterBroadcastProcessor. Same delivery
        // profile as seller campaigns; durable across restarts/deploys.
        name: QUEUE_NAMES.NEWSLETTER_BROADCASTS,
        defaultJobOptions: {
          attempts: 4,
          backoff: { type: 'exponential', delay: 15_000 },
          removeOnComplete: { count: 5000 },
          removeOnFail: { count: 5000 },
        },
      },
      {
        // Marketing sends (WhatsApp / SMS): one job per batch of already-claimed messages. A retry never double-sends: a message is
        // claimed (queued -> sending) before it goes out and a message stuck in `sending` is failed, never retried blindly.
        name: QUEUE_NAMES.MESSAGING_SEND,
        defaultJobOptions: { attempts: 3, backoff: { type: 'exponential', delay: 20_000 }, removeOnComplete: { count: 2000 }, removeOnFail: { count: 2000 } },
      },
      {
        // Fulfilment requests to a 3PL: one job per request, 4 attempts with exponential backoff (a redelivered job is a no-op).
        name: QUEUE_NAMES.FULFILLMENT_SEND,
        defaultJobOptions: { attempts: 4, backoff: { type: 'exponential', delay: 60_000 }, removeOnComplete: { count: 2000 }, removeOnFail: { count: 2000 } },
      },
      {
        // A theme ZIP import survives a deploy/restart mid-job: the job only carries the small
        // `{jobId}` key (the ZIP bytes live in Mongo, see ThemeImportJob.archive), so Redis/BullMQ
        // can hand it to a fresh worker process after a restart instead of the job simply vanishing
        // (see ThemeImportProcessor). 2 attempts covers a transient Mongo hiccup; re-running the
        // whole import is safe either way since it only ever creates a NEW revision.
        name: QUEUE_NAMES.THEME_IMPORT,
        defaultJobOptions: {
          attempts: 2,
          backoff: { type: 'fixed', delay: 5_000 },
          removeOnComplete: { count: 200 },
          removeOnFail: { count: 200 },
        },
      },
      {
        // A store's move from Shopify (ShopifyMigrationProcessor). Long-running; re-running it is safe because every
        // record is linked to its Shopify id, so a restart updates instead of duplicating.
        name: QUEUE_NAMES.SHOPIFY_MIGRATION,
        defaultJobOptions: {
          attempts: 2,
          backoff: { type: 'fixed', delay: 60_000 },
          removeOnComplete: { count: 200 },
          removeOnFail: { count: 200 },
        },
      },
      {
        // A store's move from WooCommerce (WooMigrationProcessor). Long-running; re-running it is safe because every
        // record is linked to its WooCommerce id, so a restart updates instead of duplicating.
        name: QUEUE_NAMES.WOO_MIGRATION,
        defaultJobOptions: {
          attempts: 2,
          backoff: { type: 'fixed', delay: 60_000 },
          removeOnComplete: { count: 200 },
          removeOnFail: { count: 200 },
        },
      },
      {
        // A product import (Visual Bulk Editor) survives a deploy/restart mid-job:
        // the job only carries `{jobId}` and the CSV lives on ImportJob.csv in Mongo,
        // so a fresh worker picks the same job back up (see ProductImportProcessor).
        // 2 attempts covers a transient Mongo hiccup; re-running is safe (existing SKUs update).
        name: QUEUE_NAMES.PRODUCT_IMPORT,
        defaultJobOptions: {
          attempts: 2,
          backoff: { type: 'fixed', delay: 5_000 },
          removeOnComplete: { count: 500 },
          removeOnFail: { count: 500 },
        },
      },
    ),
  ],
  exports: [BullModule],
})
export class QueueModule {}
