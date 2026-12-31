import { isFeedChannel, publishedFilter } from './feed-channels.util';

describe('feed channels', () => {
  it('a channel skips only the products hidden from it', () => {
    expect(publishedFilter('google')).toEqual({ hiddenChannels: { $ne: 'google' } });
  });
  it('feed health skips only products published nowhere', () => {
    expect(publishedFilter()).toEqual({ $nor: [{ hiddenChannels: { $all: ['google', 'meta', 'tiktok'] } }] });
  });
  it('accepts only known channels', () => {
    expect(isFeedChannel('meta')).toBe(true);
    expect(isFeedChannel('amazon')).toBe(false);
  });
});
