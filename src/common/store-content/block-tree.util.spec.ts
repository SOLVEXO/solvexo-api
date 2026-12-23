import { blockDepth, countBlocks, mapBlocks, walkBlocks } from './block-tree.util';

const tree = [
  { type: 'group', settings: {}, blocks: [{ type: 'heading', settings: {} }, { type: 'group', settings: {}, blocks: [{ type: 'paragraph', settings: {} }] }] },
  { type: 'divider', settings: {} },
];

describe('block tree helpers', () => {
  it('walks parents before children with depth and parent', () => {
    const seen: string[] = [];
    walkBlocks(tree, (b, depth, parent) => seen.push(`${depth}:${b.type}<${parent?.type ?? '-'}`));
    expect(seen).toEqual(['1:group<-', '2:heading<group', '2:group<group', '3:paragraph<group', '1:divider<-']);
  });

  it('counts every block and measures depth', () => {
    expect(countBlocks(tree)).toBe(5);
    expect(blockDepth(tree)).toBe(3);
    expect(countBlocks(undefined)).toBe(0);
    expect(blockDepth([])).toBe(0);
  });

  it('maps the whole tree on a copy, children included, leaving leaves without a blocks field', () => {
    const out = mapBlocks(tree as any[], (b) => ({ ...b, settings: { ...b.settings, seen: true } }));
    expect(countBlocks(out)).toBe(5);
    expect((out[0].blocks as any[])[1].blocks[0].settings.seen).toBe(true);
    expect('blocks' in out[1]).toBe(false);
    expect((tree[0].blocks as any[])[0].settings).toEqual({});
  });
});
