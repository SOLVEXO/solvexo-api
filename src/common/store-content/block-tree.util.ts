/**
 * Nested blocks: a block may hold child blocks in `blocks` (a leaf has none). These helpers are the ONE way to walk, map or measure
 * a block tree, so code that clones, copies or reads blocks never forgets the children. Nothing here knows about block types.
 */
export interface TreeBlock {
  type?: string;
  settings?: Record<string, any>;
  blocks?: TreeBlock[] | null;
  [key: string]: any;
}

/** Visits every block, parents before children. `depth` is 1 for a section's own blocks. */
export function walkBlocks(blocks: TreeBlock[] | null | undefined, visit: (block: TreeBlock, depth: number, parent: TreeBlock | null) => void, depth = 1, parent: TreeBlock | null = null): void {
  for (const block of Array.isArray(blocks) ? blocks : []) {
    visit(block, depth, parent);
    walkBlocks(block?.blocks, visit, depth + 1, block);
  }
}

/** A copy of the tree where every block (children first) is passed through `fn`. Returns plain objects; the input is not touched. */
export function mapBlocks<T extends TreeBlock>(blocks: T[] | null | undefined, fn: (block: T, depth: number) => T, depth = 1): T[] {
  return (Array.isArray(blocks) ? blocks : []).map((block) => {
    const kids = Array.isArray(block?.blocks) ? mapBlocks(block.blocks as T[], fn, depth + 1) : block?.blocks;
    return fn({ ...block, ...(kids !== undefined ? { blocks: kids } : {}) } as T, depth);
  });
}

/** How many blocks the tree holds in total (children included). */
export function countBlocks(blocks: TreeBlock[] | null | undefined): number {
  let n = 0;
  walkBlocks(blocks, () => { n += 1; });
  return n;
}

/** The deepest level the tree reaches (0 = no blocks, 1 = only a section's own blocks). */
export function blockDepth(blocks: TreeBlock[] | null | undefined): number {
  let deepest = 0;
  walkBlocks(blocks, (_b, depth) => { if (depth > deepest) deepest = depth; });
  return deepest;
}
