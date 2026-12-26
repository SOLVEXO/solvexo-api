/* eslint-disable prettier/prettier */
import { messagingAnyEnabled, messagingChannelEnabled } from './messaging-enabled.util';

describe('messaging channel switches', () => {
  it('SMS is on by default; WhatsApp needs the platform switch', () => {
    expect(messagingChannelEnabled('sms', {} as any)).toBe(true);
    expect(messagingChannelEnabled('whatsapp', {} as any)).toBe(false);
    expect(messagingChannelEnabled('whatsapp', { MESSAGING_CAMPAIGNS_ENABLED: 'true' } as any)).toBe(true);
  });
  it('SMS can be switched off on its own, or by the old switch set to false', () => {
    expect(messagingChannelEnabled('sms', { SMS_CAMPAIGNS_ENABLED: 'false' } as any)).toBe(false);
    expect(messagingChannelEnabled('sms', { MESSAGING_CAMPAIGNS_ENABLED: 'false' } as any)).toBe(false);
    expect(messagingChannelEnabled('sms', { MESSAGING_CAMPAIGNS_ENABLED: 'true' } as any)).toBe(true);
  });
  it('turning SMS off does not touch WhatsApp', () => {
    const env = { MESSAGING_CAMPAIGNS_ENABLED: 'true', SMS_CAMPAIGNS_ENABLED: 'false' } as any;
    expect(messagingChannelEnabled('whatsapp', env)).toBe(true);
    expect(messagingAnyEnabled(env)).toBe(true);
    expect(messagingAnyEnabled({ SMS_CAMPAIGNS_ENABLED: 'false' } as any)).toBe(false);
  });
});
