import { applyOrderChannel, orderChannelLabel, orderChannelOf } from './order-channel.util';

describe('order channel', () => {
  it('reads the channel from what the order already stores', () => {
    expect(orderChannelOf({ channel: 'pos', checkoutId: 'pos-s1-r1' })).toBe('pos');
    expect(orderChannelOf({ checkoutId: 'draft-abc' })).toBe('draft');
    expect(orderChannelOf({ checkoutId: 'exchange-1-2' })).toBe('exchange');
    expect(orderChannelOf({ checkoutId: 'woocommerce-s1-9' })).toBe('import');
    expect(orderChannelOf({ checkoutId: 'shopify-9' })).toBe('import');
    expect(orderChannelOf({ checkoutId: '65f0c0c0c0c0c0c0c0c0c0c0' })).toBe('online');
    expect(orderChannelLabel({ channel: null })).toBe('Online store');
  });
  it('narrows the query and ignores anything it does not know', () => {
    const online: Record<string, any> = {};
    applyOrderChannel('online', online);
    expect(online.channel).toEqual({ $ne: 'pos' });
    expect(online.checkoutId.$not.test('draft-1')).toBe(true);
    const pos: Record<string, any> = {};
    applyOrderChannel('pos', pos);
    expect(pos).toEqual({ channel: 'pos' });
    const bad: Record<string, any> = {};
    applyOrderChannel({ $ne: null }, bad);
    applyOrderChannel('all', bad);
    expect(bad).toEqual({});
  });
});
