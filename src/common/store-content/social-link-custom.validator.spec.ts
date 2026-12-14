/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { validateBlockSettings } from './section-settings.validator';
import { iconPath } from '../icon-path.util';
import { sanitizeChromeItems } from '../chrome-items.util';

const ok = (settings: Record<string, any>) => expect(() => validateBlockSettings('social_link', settings)).not.toThrow();
const bad = (settings: Record<string, any>, msg?: RegExp) => {
  expect(() => validateBlockSettings('social_link', settings)).toThrow(BadRequestException);
  if (msg) expect(() => validateBlockSettings('social_link', settings)).toThrow(msg);
};

const SNAPCHAT = 'M12.206.793c.99 0 4.347.276 5.93 3.821.529 1.193.403 3.219.299 4.847l-.003.06z';

describe('social_link: the seven built-in platforms still behave as before', () => {
  it('accepts the known platforms with links, handles and WhatsApp numbers', () => {
    ok({ platform: 'instagram', url: 'https://instagram.com/shop' });
    ok({ platform: 'instagram', url: '@shop' });
    ok({ platform: 'whatsapp', url: '+92 300 1234567' });
    ok({ platform: 'facebook', url: '' });
  });
  it('still rejects an unknown platform name', () => {
    bad({ platform: 'myspace', url: 'https://myspace.com/x' });
  });
});

describe('social_link: platform "custom" (any link, any icon)', () => {
  it('accepts a brand icon saved as path data with a full https link', () => {
    ok({ platform: 'custom', url: 'https://snapchat.com/add/shop', icon: 'snapchat', iconPath: SNAPCHAT, label: 'Snapchat' });
  });
  it('accepts an uploaded image instead of a path', () => {
    ok({ platform: 'custom', url: 'https://myblog.com', iconUrl: 'https://res.cloudinary.com/x/blog.png', label: 'Blog' });
  });
  it('accepts a custom block with no link yet (the storefront hides it)', () => {
    ok({ platform: 'custom', url: '', label: '' });
  });
  it('needs an icon once there is a link', () => {
    bad({ platform: 'custom', url: 'https://myblog.com', label: 'Blog' }, /icon/i);
  });
  it('needs a full https link: no bare domains, handles or http', () => {
    bad({ platform: 'custom', url: 'myblog.com', iconPath: SNAPCHAT });
    bad({ platform: 'custom', url: '@shop', iconPath: SNAPCHAT });
    bad({ platform: 'custom', url: 'http://myblog.com', iconPath: SNAPCHAT });
    bad({ platform: 'custom', url: 'javascript:alert(1)', iconPath: SNAPCHAT });
  });
  it('rejects anything in iconPath that is not plain path data', () => {
    bad({ platform: 'custom', url: 'https://a.com', iconPath: '<script>alert(1)</script>' }, /icon/i);
    bad({ platform: 'custom', url: 'https://a.com', iconPath: 'M0 0"/><script>' });
    bad({ platform: 'custom', url: 'https://a.com', iconPath: 'M0 0'.repeat(5001) }, /too long/);
    bad({ platform: 'custom', url: 'https://a.com', iconPath: 123 as any });
  });
  it('rejects a bad icon name, a non-https image and an over-long label', () => {
    bad({ platform: 'custom', url: 'https://a.com', iconPath: SNAPCHAT, icon: 'Snap Chat!' }, /icon/);
    bad({ platform: 'custom', url: 'https://a.com', iconUrl: 'javascript:alert(1)' });
    bad({ platform: 'custom', url: 'https://a.com', iconPath: SNAPCHAT, label: 'x'.repeat(41) });
  });
});

describe('iconPath()', () => {
  it('returns "" for nothing and the path for valid data', () => {
    expect(iconPath(undefined, 'f')).toBe('');
    expect(iconPath('', 'f')).toBe('');
    expect(iconPath(SNAPCHAT, 'f')).toBe(SNAPCHAT);
  });
});

describe('floating bar / top strip items carry a picked brand icon', () => {
  const item = (extra: Record<string, unknown>) => ({ id: 'a', kind: 'link', zone: 'right', label: 'Chat', url: 'https://t.me/shop', ...extra });
  it('keeps a valid iconPath and lets an item be icon-only', () => {
    const [out] = sanitizeChromeItems([item({ icon: 'telegram', iconPath: SNAPCHAT })], 'items');
    expect(out.iconPath).toBe(SNAPCHAT);
    const [iconOnly] = sanitizeChromeItems([item({ label: '', icon: '', iconPath: SNAPCHAT })], 'items');
    expect(iconOnly.iconPath).toBe(SNAPCHAT);
  });
  it('defaults to no iconPath and rejects unsafe path data', () => {
    expect(sanitizeChromeItems([item({})], 'items')[0].iconPath).toBe('');
    expect(() => sanitizeChromeItems([item({ iconPath: '<svg onload=x>' })], 'items')).toThrow(BadRequestException);
  });
});

describe('popup links: brand icon from the library', () => {
  const item = (links: any[]) => [{ id: 'a', kind: 'popup', label: 'Menu', popup: { links } }];
  const run = (links: any[]) => (sanitizeChromeItems(item(links), 'items')[0].popup as any).links;

  it('keeps a valid iconPath on a popup link', () => {
    const out = run([{ label: 'Snap', url: 'https://snapchat.com', icon: 'snapchat', iconPath: SNAPCHAT }]);
    expect(out[0].iconPath).toBe(SNAPCHAT);
    expect(out[0].icon).toBe('snapchat');
  });
  it('defaults to no iconPath for a link without one', () => {
    expect(run([{ label: 'Home', url: '/', icon: 'home' }])[0].iconPath).toBe('');
  });
  it('rejects markup smuggled in as an iconPath', () => {
    expect(() => run([{ label: 'x', url: '/', iconPath: 'M0 0"/><script>' }])).toThrow(BadRequestException);
  });
  it('rejects an iconPath over the size limit', () => {
    expect(() => run([{ label: 'x', url: '/', iconPath: 'M0 0'.repeat(5001) }])).toThrow(/too long/);
  });
});
