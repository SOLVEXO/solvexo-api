/** Sales channels that read a product feed. A product is published to all of them unless listed in `hiddenChannels`. */
export const FEED_CHANNELS = ['google', 'meta', 'tiktok'] as const;
export type FeedChannel = (typeof FEED_CHANNELS)[number];

export const isFeedChannel = (v: unknown): v is FeedChannel => FEED_CHANNELS.includes(v as FeedChannel);

/**
 * Mongo filter for the products one channel may read. Without a channel (feed health) it leaves out only products
 * that are published nowhere. Products saved before this field existed have no `hiddenChannels` and always match.
 */
export function publishedFilter(channel?: FeedChannel): Record<string, unknown> {
  if (channel) return { hiddenChannels: { $ne: channel } };
  return { $nor: [{ hiddenChannels: { $all: [...FEED_CHANNELS] } }] };
}
