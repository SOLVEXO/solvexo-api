/* eslint-disable prettier/prettier */
import type { Channel } from './messaging-rules.util';

/**
 * Which messaging channels the platform has switched on.
 * - WhatsApp talks to Meta's Cloud API (not yet checked on a live account): ON only when MESSAGING_CAMPAIGNS_ENABLED=true.
 * - SMS uses the seller's own, test-verified HTTP gateway: ON by default; the platform owner can switch it off with
 *   SMS_CAMPAIGNS_ENABLED=false (or by setting MESSAGING_CAMPAIGNS_ENABLED=false explicitly).
 */
export function messagingChannelEnabled(channel: Channel, env: NodeJS.ProcessEnv = process.env): boolean {
  if (channel === 'whatsapp') return env.MESSAGING_CAMPAIGNS_ENABLED === 'true';
  return env.SMS_CAMPAIGNS_ENABLED !== 'false' && env.MESSAGING_CAMPAIGNS_ENABLED !== 'false';
}

export const messagingAnyEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  messagingChannelEnabled('whatsapp', env) || messagingChannelEnabled('sms', env);
