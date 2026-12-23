import { carrySections } from './theme-content-carry.service';

describe('theme carry keeps nested blocks', () => {
  it('copies a layout_grid section with its group tree untouched', () => {
    const section = {
      type: 'layout_grid',
      settings: { columns: 2 },
      blocks: [{ type: 'group', settings: { direction: 'row' }, blocks: [{ type: 'layout_item', settings: { kind: 'text' } }, { type: 'group', settings: {}, blocks: [{ type: 'layout_item', settings: {} }] }] }],
    };
    const { kept, skipped } = carrySections([section], 'theme-04-tech');
    expect(skipped).toBe(0);
    expect(kept).toHaveLength(1);
    expect(JSON.stringify(kept[0].blocks)).toBe(JSON.stringify(section.blocks));
  });
});
