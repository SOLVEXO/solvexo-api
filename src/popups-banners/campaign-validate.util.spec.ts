import { BadRequestException } from '@nestjs/common';
import { MAX_BLOCKS_PER_CAMPAIGN, cleanCampaignInput, cleanDesign, cleanRules } from './campaign-validate.util';

const block = (over: Record<string, unknown> = {}) => ({ id: 'b1', type: 'heading', props: { text: 'Hello' }, ...over });

describe('popup / banner validation', () => {
  it('accepts a full design and keeps what it was given', () => {
    const out = cleanDesign({
      columns: 2, columnWidths: [5, 6], gap: 24, shape: 'arch', background: { type: 'pattern', color: '@bg', pattern: 'arches', patternColor: '@primary', patternOpacity: 12 },
      overlay: { on: true, opacity: 60 }, closeButton: { show: true, look: 'circle' },
      blocks: [
        block({ column: 1 }),
        { id: 'b2', type: 'float_card', props: { icon: 'truck', title: 'Free delivery', subtitle: 'Over 3,000' }, float: { x: 30, y: 17, rotate: -3, z: 6, anim: 'float' } },
        { id: 'b3', type: 'button', props: { label: 'Shop', action: 'link', href: '/collections', bg: '#112233' }, style: { borderRadius: 12, hover: 'lift', animation: 'fade' } },
      ],
    });
    expect((out.blocks as unknown[]).length).toBe(3);
    expect(out.columns).toBe(2);
  });

  it('rejects an unknown block type and an unknown option', () => {
    expect(() => cleanDesign({ blocks: [{ id: 'x', type: 'script', props: {} }] })).toThrow(BadRequestException);
    expect(() => cleanDesign({ blocks: [block({ props: { text: 'a', onclick: 'alert(1)' } })] })).toThrow(BadRequestException);
    expect(() => cleanDesign({ evil: true })).toThrow(BadRequestException);
  });

  it('only lets safe links and pictures through', () => {
    const btn = (href: unknown) => ({ blocks: [{ id: 'b', type: 'button', props: { label: 'x', href } }] });
    expect(() => cleanDesign(btn('javascript:alert(1)'))).toThrow(BadRequestException);
    expect(() => cleanDesign(btn('data:text/html,hi'))).toThrow(BadRequestException);
    expect(() => cleanDesign(btn('//evil.com'))).toThrow(BadRequestException);
    expect(() => cleanDesign(btn('http://insecure.com'))).toThrow(BadRequestException);
    expect(() => cleanDesign(btn('/collections/sale'))).not.toThrow();
    expect(() => cleanDesign(btn('https://wa.me/923001234567'))).not.toThrow();
    expect(() => cleanDesign(btn('tel:+923001234567'))).not.toThrow();
    expect(() => cleanDesign({ blocks: [{ id: 'i', type: 'image', props: { src: 'http://x.com/a.png' } }] })).toThrow(BadRequestException);
    expect(() => cleanDesign({ blocks: [{ id: 'i', type: 'image', props: { src: 'https://x.com/a.png' } }] })).not.toThrow();
  });

  it('checks colours, ranges and the column a block sits in', () => {
    expect(() => cleanDesign({ blocks: [block({ props: { text: 'a', color: 'red' } })] })).toThrow(BadRequestException);
    expect(() => cleanDesign({ blocks: [block({ props: { text: 'a', color: '@primary' } })] })).not.toThrow();
    expect(() => cleanDesign({ blocks: [block({ props: { text: 'a', size: 9999 } })] })).toThrow(BadRequestException);
    expect(() => cleanDesign({ columns: 2, blocks: [block({ column: 3 })] })).toThrow(BadRequestException);
    expect(() => cleanDesign({ columns: 9 })).toThrow(BadRequestException);
  });

  it('validates the block Style with the same rules as page blocks', () => {
    expect(() => cleanDesign({ blocks: [block({ style: { hover: 'explode' } })] })).toThrow(BadRequestException);
    expect(() => cleanDesign({ blocks: [block({ style: { backgroundImage: 'url(x)' } })] })).toThrow(BadRequestException);
    expect(() => cleanDesign({ blocks: [block({ style: { backgroundColor: '#ffffff', animation: 'wipe', loop: 'float' } })] })).not.toThrow();
  });

  it('refuses duplicate ids and an absurd number of blocks', () => {
    expect(() => cleanDesign({ blocks: [block(), block()] })).toThrow(BadRequestException);
    const many = Array.from({ length: MAX_BLOCKS_PER_CAMPAIGN + 1 }, (_, i) => ({ id: `b${i}`, type: 'spacer', props: {} }));
    expect(() => cleanDesign({ blocks: many })).toThrow(BadRequestException);
    const ok = Array.from({ length: 200 }, (_, i) => ({ id: `b${i}`, type: 'spacer', props: {} }));
    expect(() => cleanDesign({ blocks: ok })).not.toThrow();
  });

  it('cleans rules: patterns, countries, times', () => {
    const r = cleanRules({ trigger: 'scroll', scrollPct: 40, pages: 'custom', pageList: ['/collections/*'], audience: { countries: ['pk', 'AE'], devices: 'mobile' }, schedule: { fromTime: '09:00', toTime: '21:30', days: [1, 2] }, frequency: { mode: 'days', days: 3 } });
    expect((r.audience as { countries: string[] }).countries).toEqual(['PK', 'AE']);
    expect(() => cleanRules({ pageList: ['https://evil.com'] })).toThrow(BadRequestException);
    expect(() => cleanRules({ pageList: ['/a b'] })).toThrow(BadRequestException);
    expect(() => cleanRules({ schedule: { fromTime: '25:00' } })).toThrow(BadRequestException);
    expect(() => cleanRules({ audience: { countries: ['PAK'] } })).toThrow(BadRequestException);
    expect(() => cleanRules({ trigger: 'whenever' })).toThrow(BadRequestException);
    expect(() => cleanRules({ schedule: { days: [7] } })).toThrow(BadRequestException);
  });

  it('needs a name and a kind on create, but not on a partial update', () => {
    expect(() => cleanCampaignInput({ kind: 'popup' }, false)).toThrow(BadRequestException);
    expect(() => cleanCampaignInput({ name: 'x', kind: 'carousel' }, false)).toThrow(BadRequestException);
    expect(cleanCampaignInput({ name: ' Sale ', kind: 'popup', design: { blocks: [] }, rules: {} }, false).name).toBe('Sale');
    expect(cleanCampaignInput({ design: { blocks: [] } }, true).name).toBe(undefined);
  });
});
