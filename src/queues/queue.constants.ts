export const QUEUE_NAMES = {
  STRIPE_WEBHOOKS: 'stripe-webhooks',
  SUBSCRIPTION_EMAILS: 'subscription-emails',
  SEO_SITEMAP: 'seo-sitemap',
  SEO_AUDIT: 'seo-audit',
  SEO_AI: 'seo-ai',
  NOTIFICATIONS: 'notifications',
  EMAIL_CAMPAIGNS: 'email-campaigns',
  NEWSLETTER_BROADCASTS: 'newsletter-broadcasts',
  THEME_IMPORT: 'theme-import',
  PRODUCT_IMPORT: 'product-import',
  MEMBERSHIP_BILLING: 'membership-billing',
  MESSAGING_SEND: 'messaging-send',
  FULFILLMENT_SEND: 'fulfillment-send',
  SHOPIFY_MIGRATION: 'shopify-migration',
  WOO_MIGRATION: 'woo-migration',
} as const;

export const STRIPE_WEBHOOK_JOB = 'process-stripe-event';
export const SUBSCRIPTION_EMAIL_JOB = 'send-subscription-email';
export const NOTIFICATION_PUSH_JOB = 'send-notification-push';
export const NOTIFICATION_EMAIL_JOB = 'send-notification-email';
export const NOTIFICATION_WHATSAPP_JOB = 'send-notification-whatsapp';
export const NOTIFICATION_POS_TILL_JOB = 'send-notification-pos-till';
export const EMAIL_CAMPAIGN_SEND_JOB = 'send-email-campaign-message';
export const NEWSLETTER_BROADCAST_SEND_JOB = 'send-newsletter-broadcast-message';

export const SEO_SITEMAP_REGENERATE_JOB = 'regenerate-sitemap';
export const SEO_AUDIT_RUN_JOB = 'run-audit';
export const SEO_AI_GENERATE_JOB = 'generate-suggestion';
export const SEO_AI_GENERATE_BULK_JOB = 'generate-suggestion-bulk';

export const THEME_IMPORT_JOB = 'import-theme-zip';
export const SHOPIFY_MIGRATION_JOB = 'move-shopify-store';
export const SHOPIFY_INVITES_JOB = 'invite-shopify-customers';
export const WOO_MIGRATION_JOB = 'move-woo-store';
export const WOO_INVITES_JOB = 'invite-woo-customers';
export const PRODUCT_IMPORT_JOB = 'import-products-csv';
export const MEMBERSHIP_BILLING_JOB = 'run-membership-billing';

/** Store moves run side by side, up to this many at once per worker process. With one at a time (BullMQ's default) a
 *  long move for one store left every other store's move queued for hours with every step showing "Waiting". Two moves
 *  for the same store never run together: starting one is refused while another is active (see moveIsActive). */
export const MOVE_WORKER_CONCURRENCY = 3;
