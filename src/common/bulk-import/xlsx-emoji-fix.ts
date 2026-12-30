import JSZip from 'jszip';

/**
 * Two faults of the Excel library (exceljs 4.4) that break emoji and other characters outside the basic
 * plane: it cuts long XML text every 16k UTF-16 units, sometimes through the middle of one character,
 * which then comes out as "��".
 */

/* eslint-disable @typescript-eslint/no-require-imports */
const { ZipWriter } = require('exceljs/lib/utils/zip-stream') as {
  ZipWriter: { prototype: { append: (data: unknown, options: unknown) => void } };
};

// Writing: hand the zip library ready-made bytes, so it has no string to cut.
const append = ZipWriter.prototype.append;
ZipWriter.prototype.append = function (this: unknown, data: unknown, options: unknown) {
  const base64 = !!(options as { base64?: boolean } | undefined)?.base64;
  append.call(this, typeof data === 'string' && !base64 ? Buffer.from(data, 'utf8') : data, options);
};

/** Reading: write those characters as XML numbers (plain ASCII) before exceljs opens the file. */
export async function protectXlsxEmoji(file: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(file);
  let changed = false;
  for (const name of Object.keys(zip.files)) {
    if (!name.endsWith('.xml')) continue;
    const xml = (await zip.files[name].async('nodebuffer')).toString('utf8');
    const safe = xml.replace(/[\u{10000}-\u{10FFFF}]/gu, (ch) => `&#x${ch.codePointAt(0)!.toString(16)};`);
    if (safe === xml) continue;
    zip.file(name, Buffer.from(safe, 'utf8'));
    changed = true;
  }
  return changed ? zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) : file;
}
