/**
 * Old hero slides were saved before the editor stored the picture's shape (`settings.imageRatio` = width / height).
 * Without it the storefront cannot reserve the hero's height, so the page jumps when the picture loads.
 * This script reads each slide's picture size (first bytes of the image only) and stores the ratio next to the picture.
 *
 * DRY RUN by default: prints what it would change and writes nothing.  `--apply` writes.
 *   MONGO_URI=<uri> node node_modules/ts-node/dist/bin.js --transpile-only -r tsconfig-paths/register scripts/backfill-hero-image-ratio.ts [--store=<storeId>] [--limit=<n slides>] [--apply]
 *
 * Rules (nothing is guessed):
 *  - looks at the live AND draft sections of store pages and of page templates (published versions/history are left alone);
 *  - only `hero_slide` blocks that have an https `imageUrl` and no valid `imageRatio` (0.2 .. 8);
 *  - the size comes from the picture itself (PNG, JPEG, GIF, WebP); a picture that cannot be read is listed and skipped;
 *  - each write only happens if the slide still holds the SAME picture link (a seller edit in between is never overwritten);
 *  - on `--apply` a JSON backup of every changed path is written next to where you run the script.
 * Re-running is safe: a slide that has a ratio no longer qualifies.
 */
import fs from 'fs';
import mongoose from 'mongoose';

const apply = process.argv.includes('--apply');
const arg = (name: string) => (process.argv.find((a) => a.startsWith(`--${name}=`)) ?? '').slice(name.length + 3);
const onlyStore = arg('store');
const limit = Number(arg('limit')) || Infinity;
const uri = process.env.MONGO_URI ?? '';
if (!uri) { console.error('Set MONGO_URI.'); process.exit(1); }

/** Width and height from the first bytes of a PNG / GIF / WebP / JPEG file. */
export function imageSize(b: Buffer): { width: number; height: number } | null {
  if (b.length < 24) return null;
  if (b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.toString('ascii', 0, 3) === 'GIF') return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const kind = b.toString('ascii', 12, 16);
    if (kind === 'VP8 ' && b.length >= 30) return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L' && b.length >= 25) {
      const v = b.readUInt32LE(21);
      return { width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 };
    }
    if (kind === 'VP8X' && b.length >= 30) return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
    return null;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i += 1; continue; }
      const marker = b[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = b.readUInt16BE(i + 2);
      if ((marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return null;
}

/** A small copy where the host can make one (keeps the download tiny); otherwise the original, first bytes only. */
function probeUrl(url: string): string {
  if (/^https:\/\/res\.cloudinary\.com\/.*\/upload\//.test(url)) return url.replace('/upload/', '/upload/w_240,c_limit,f_jpg,q_60/').replace(/\/upload\/w_240,c_limit,f_jpg,q_60\/w_\d+,c_limit,q_auto,f_auto\//, '/upload/w_240,c_limit,f_jpg,q_60/');
  if (/^https:\/\/images\.pexels\.com\//.test(url) && /[?&]w=\d+/.test(url)) return url.replace(/([?&]w=)\d+/, '$1240');
  return url;
}

const cache = new Map<string, number | null>();
async function ratioOf(url: string): Promise<number | null> {
  if (cache.has(url)) return cache.get(url)!;
  let result: number | null = null;
  try {
    const res = await fetch(probeUrl(url), { headers: { Range: 'bytes=0-262143', 'User-Agent': 'solvexo-backfill/1.0' }, signal: AbortSignal.timeout(15000) });
    if (res.ok || res.status === 206) {
      const buf = Buffer.from(await res.arrayBuffer());
      const size = imageSize(buf.subarray(0, 262144));
      if (size && size.width > 0 && size.height > 0) {
        const r = Math.round((size.width / size.height) * 1000) / 1000;
        if (r > 0.2 && r < 8) result = r;
      }
    }
  } catch { /* unreadable: stays null */ }
  cache.set(url, result);
  return result;
}

type Slide = { id: string; collection: string; path: string; url: string; where: string };

(async () => {
  await mongoose.connect(uri);
  const db = mongoose.connection.db!;
  const targets: Array<{ collection: string; arrays: string[] }> = [
    { collection: 'storepages', arrays: ['sections', 'draft.sections', 'draftSections'] },
    { collection: 'collectiontemplates', arrays: ['sections', 'draft.sections'] },
  ];

  const slides: Slide[] = [];
  const stores = new Set<string>();
  for (const t of targets) {
    const filter: Record<string, unknown> = onlyStore ? { storeId: onlyStore } : {};
    const cursor = db.collection(t.collection).find(filter);
    for await (const doc of cursor) {
      for (const arr of t.arrays) {
        const sections = arr.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), doc);
        if (!Array.isArray(sections)) continue;
        sections.forEach((sec: any, si: number) => {
          (sec?.blocks ?? []).forEach((blk: any, bi: number) => {
            const s = blk?.settings;
            if (blk?.type !== 'hero_slide' || !s) return;
            if (typeof s.imageUrl !== 'string' || !/^https:\/\//.test(s.imageUrl)) return;
            if (typeof s.imageRatio === 'number' && s.imageRatio > 0.2 && s.imageRatio < 8) return;
            slides.push({ id: String(doc._id), collection: t.collection, path: `${arr}.${si}.blocks.${bi}.settings`, url: s.imageUrl, where: `store ${doc.storeId ?? '?'} ${doc.slug ?? doc.templateKey ?? ''} ${arr}` });
            stores.add(String(doc.storeId ?? ''));
          });
        });
      }
    }
  }
  const todo = slides.slice(0, limit);
  console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${slides.length} hero slide(s) without a ratio in ${stores.size} store(s)${todo.length < slides.length ? ` (taking the first ${todo.length})` : ''}`);

  const backup: Array<{ collection: string; id: string; path: string; url: string; ratio: number }> = [];
  let ok = 0, unreadable = 0, written = 0, changedMeanwhile = 0;
  for (const s of todo) {
    const r = await ratioOf(s.url);
    if (r == null) { unreadable += 1; console.log(`  SKIP (picture not readable) ${s.where} ${s.url.slice(0, 100)}`); continue; }
    ok += 1;
    console.log(`  ${s.where}: ${r}`);
    if (!apply) continue;
    const res = await db.collection(s.collection).updateOne(
      { _id: new mongoose.Types.ObjectId(s.id), [`${s.path}.imageUrl`]: s.url },
      { $set: { [`${s.path}.imageRatio`]: r } },
    );
    if (res.modifiedCount) { written += 1; backup.push({ collection: s.collection, id: s.id, path: `${s.path}.imageRatio`, url: s.url, ratio: r }); } else changedMeanwhile += 1;
  }
  if (apply && backup.length) {
    const file = `backfill-hero-image-ratio-${Date.now()}.json`;
    fs.writeFileSync(file, JSON.stringify(backup, null, 2));
    console.log(`Backup of the added paths written to ${file} (undo = $unset each path).`);
  }
  console.log(`Readable: ${ok}, unreadable: ${unreadable}${apply ? `, written: ${written}, changed meanwhile (skipped): ${changedMeanwhile}` : ' (nothing written: dry run)'}`);
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
