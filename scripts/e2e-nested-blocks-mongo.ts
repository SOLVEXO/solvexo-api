/**
 * Real-MongoDB check of nested blocks: a StorePage saved with a group inside a group keeps every child (with ids), a flat page is
 * untouched (leaf blocks get no `blocks` field), updates keep children, duplicate-style id stripping works, and the real validator
 * refuses bad trees. Local database only (the script refuses any other URI and drops its database).
 *   MONGO_URI=mongodb://127.0.0.1:27082/nested_blocks_e2e node node_modules/ts-node/dist/bin.js -r tsconfig-paths/register scripts/e2e-nested-blocks-mongo.ts
 */
import mongoose from 'mongoose';
import { StorePage, StorePageSchema } from '../src/store-pages/schemas/store-page.schema';
import { SECTION_ALLOWED_BLOCK_TYPES, validateBlocksOfType } from '../src/common/store-content/section-settings.validator';
import { blockDepth, countBlocks } from '../src/common/store-content/block-tree.util';

const uri = process.env.MONGO_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) { console.error('Refusing: set MONGO_URI to a LOCAL mongodb.'); process.exit(1); }
let failed = 0;
const check = (name: string, ok: boolean, detail = '') => { console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`); if (!ok) failed++; };

(async () => {
  const conn = await mongoose.createConnection(uri).asPromise();
  const Page = conn.model<any>(StorePage.name, StorePageSchema);
  try {
    const tree = [
      { type: 'heading', settings: { text: 'Top' } },
      { type: 'group', settings: { direction: 'row', gap: 12 }, blocks: [
        { type: 'paragraph', settings: { text: 'A' } },
        { type: 'group', settings: {}, blocks: [{ type: 'paragraph', settings: { text: 'Deep' } }] },
      ] },
    ];
    validateBlocksOfType(tree as any, SECTION_ALLOWED_BLOCK_TYPES.rich_text);
    check('the validator accepts the tree', true, `${countBlocks(tree)} blocks, depth ${blockDepth(tree)}`);

    const page: any = await Page.create({ storeId: 's1', type: 'custom', slug: 'nested', title: 'Nested', sections: [{ type: 'rich_text', settings: {}, blocks: tree }] });
    const saved: any = await Page.findById(page._id).lean();
    const blocks = saved.sections[0].blocks;
    check('children survive a save and reload', countBlocks(blocks) === 5 && blockDepth(blocks) === 3);
    check('top blocks keep their own _id', blocks.every((b: any) => b._id));
    const group = blocks[1];
    check('children got _ids', group.blocks.every((c: any) => typeof c._id === 'string' && c._id.length === 24) && group.blocks[1].blocks[0]._id);
    check('a leaf block has no blocks field (old data shape unchanged)', blocks[0].blocks === undefined);
    check('group settings kept', group.settings.direction === 'row' && group.settings.gap === 12);

    // update through $set keeps children
    const edited = JSON.parse(JSON.stringify(blocks));
    edited[1].blocks[0].settings.text = 'A2';
    await Page.updateOne({ _id: page._id }, { $set: { 'draft.sections': [{ type: 'rich_text', settings: {}, blocks: edited }] } });
    const again: any = await Page.findById(page._id).lean();
    check('a draft written with $set keeps the nested children', again.draft.sections[0].blocks[1].blocks[0].settings.text === 'A2' && countBlocks(again.draft.sections[0].blocks) === 5);

    // a child saved WITHOUT an id gets one on create
    const p2: any = await Page.create({ storeId: 's1', type: 'custom', slug: 'noid', title: 'x', sections: [{ type: 'rich_text', settings: {}, blocks: [{ type: 'group', settings: {}, blocks: [{ type: 'paragraph', settings: { text: 'x' } }] }] }] });
    const l2: any = await Page.findById(p2._id).lean();
    check('a child sent without an id is given one', !!l2.sections[0].blocks[0].blocks[0]._id);

    // bad trees are refused by the real validator
    let refused = 0;
    for (const bad of [
      [{ type: 'group', settings: {}, blocks: [{ type: 'group', settings: {}, blocks: [{ type: 'group', settings: {}, blocks: [{ type: 'group', settings: {} }] }] }] }],
      [{ type: 'heading', settings: { text: 'x' }, blocks: [{ type: 'heading', settings: { text: 'y' } }] }],
      [{ type: 'group', settings: {}, blocks: [{ type: 'hero_slide', settings: { imageUrl: 'https://x.test/a.jpg' } }] }],
    ]) { try { validateBlocksOfType(bad as any, SECTION_ALLOWED_BLOCK_TYPES.rich_text); } catch { refused++; } }
    check('too deep, leaf with children, and wrong child type are all refused', refused === 3);

    // duplicate-style id stripping (same function shape as StorePagesService.duplicatePage)
    const stripIds = (v: any): any => Array.isArray(v) ? v.map(stripIds) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== '_id').map(([k, x]) => [k, stripIds(x)])) : v;
    const copy = stripIds(JSON.parse(JSON.stringify(saved.sections)));
    const dup: any = await Page.create({ storeId: 's1', type: 'custom', slug: 'nested-copy', title: 'Copy', sections: copy });
    const dupSaved: any = await Page.findById(dup._id).lean();
    const ids = new Set<string>();
    const collect = (list: any[]) => list.forEach((b) => { ids.add(String(b._id)); if (b.blocks) collect(b.blocks); });
    collect(dupSaved.sections[0].blocks);
    check('a duplicated page keeps the whole tree and every block has its own new id', countBlocks(dupSaved.sections[0].blocks) === 5 && ids.size === 5);
  } catch (e) {
    console.log('FAIL unexpected error', e); failed++;
  } finally {
    await conn.dropDatabase();
    await conn.close();
  }
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nALL CHECKS OK');
  process.exit(failed ? 1 : 0);
})();
