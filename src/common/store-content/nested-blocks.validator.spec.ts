import { BadRequestException } from '@nestjs/common';
import { MAX_BLOCKS_PER_SECTION, SECTION_ALLOWED_BLOCK_TYPES, validateBlocksOfType } from './section-settings.validator';

const leaf = (type = 'heading', settings: Record<string, any> = { text: 'Hi' }) => ({ type, settings });
const group = (blocks: any[], settings: Record<string, any> = {}) => ({ type: 'group', settings, blocks });
const check = (blocks: any[], section: 'rich_text' | 'layout_grid' = 'rich_text') => validateBlocksOfType(blocks, SECTION_ALLOWED_BLOCK_TYPES[section]);

describe('nested blocks validation', () => {
  it('accepts a flat list exactly as before and a group with children (up to 3 levels)', () => {
    expect(() => check([leaf(), leaf('paragraph', { text: 'x' })])).not.toThrow();
    expect(() => check([group([leaf(), group([leaf('paragraph', { text: 'deep' }), group([])])])])).not.toThrow();
    expect(() => check([{ type: 'layout_item', settings: { kind: 'text', text: 'a', column: 1 } }, group([{ type: 'layout_item', settings: { kind: 'button', buttonLabel: 'Go' } }])], 'layout_grid')).not.toThrow();
  });

  it('refuses nesting deeper than 3 levels', () => {
    const tooDeep = [group([group([group([group([])])])])];
    expect(() => check(tooDeep)).toThrow(/3 levels/);
  });

  it('counts children toward the 50 block cap', () => {
    const kids = Array.from({ length: 20 }, () => leaf());
    const many = [group(kids), group(kids), group(kids)];
    expect(() => check(many)).toThrow(`A section can have up to ${MAX_BLOCKS_PER_SECTION} blocks`);
  });

  it('allows at most 20 children per container and only container types may have children', () => {
    expect(() => check([group(Array.from({ length: 21 }, () => leaf()))])).toThrow(/up to 20 blocks/);
    expect(() => check([{ type: 'heading', settings: { text: 'x' }, blocks: [leaf()] }])).toThrow(/cannot hold other blocks/);
    expect(() => check([{ type: 'heading', settings: { text: 'x' }, blocks: [] }])).not.toThrow();
  });

  it('refuses child types the container does not accept, bad child settings and a non-array blocks field', () => {
    expect(() => check([group([{ type: 'hero_slide', settings: { imageUrl: 'https://x.test/a.jpg' } }])])).toThrow(/not allowed inside "group"/);
    expect(() => check([group([leaf('heading', { text: 'x'.repeat(5000) })])])).toThrow();
    expect(() => check([{ type: 'group', settings: {}, blocks: 'nope' as any }])).toThrow(BadRequestException);
    expect(() => check([group([{ settings: {} } as any])])).toThrow(/needs a type/);
  });

  it('validates the group settings', () => {
    expect(() => check([group([], { direction: 'row', gap: 16, align: 'center', justify: 'between', wrap: true, width: 'half' })])).not.toThrow();
    expect(() => check([group([], { direction: 'diagonal' })])).toThrow();
    expect(() => check([group([], { gap: 500 })])).toThrow();
    expect(() => check([group([], { wrap: 'yes' })])).toThrow();
  });
});
