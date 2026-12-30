import { BadRequestException } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { BulkColumn, readUploadedCsv } from './bulk-import.util';
import { protectXlsxEmoji } from './xlsx-emoji-fix';
import { htmlToPlain } from './description-text';

const MAX_ROWS = 5000;

function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    const o = v as any;
    if (o.result !== undefined) return cellText(o.result); // formula
    if (o.text !== undefined) return String(o.text); // hyperlink
    if (Array.isArray(o.richText)) return o.richText.map((t: any) => t.text).join('');
    return '';
  }
  return String(v).trim();
}

/** Same as `readUploadedCsv`, but also accepts an Excel .xlsx file (first sheet) and returns it as CSV text. */
export async function readUploadedTable(file: { buffer?: Buffer; originalname?: string; size?: number } | undefined, maxBytes?: number): Promise<string> {
  const name = (file?.originalname ?? '').toLowerCase();
  if (!file?.buffer || !name.endsWith('.xlsx')) return maxBytes ? readUploadedCsv(file, maxBytes) : readUploadedCsv(file);
  if (maxBytes && file.buffer.length > maxBytes) throw new BadRequestException(`The file is larger than ${Math.round(maxBytes / 1048576)} MB — split it into smaller files.`);
  if (file.buffer.length < 4 || file.buffer[0] !== 0x50 || file.buffer[1] !== 0x4b) {
    throw new BadRequestException('This is not a valid Excel (.xlsx) file.');
  }
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load((await protectXlsxEmoji(file.buffer)) as any);
  } catch {
    throw new BadRequestException('This Excel file could not be read. Save it again as .xlsx or use CSV.');
  }
  const ws = wb.worksheets[0];
  if (!ws) throw new BadRequestException('The Excel file has no sheet.');
  if (ws.rowCount > MAX_ROWS + 1) throw new BadRequestException(`The sheet has more than ${MAX_ROWS} rows — split it into smaller files.`);
  const width = ws.columnCount;
  const rows: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const cells: string[] = [];
    for (let c = 1; c <= width; c++) cells.push(cellText(row.getCell(c).value));
    rows.push(cells);
  });
  if (!rows.length) throw new BadRequestException('The Excel file is empty.');
  const [headers, ...body] = rows;
  // Plain quoting, NOT toCsv: that adds a formula guard meant for files people open, which would change a
  // cell such as "-Summer Sale" (take the product out of a collection) on its way to the importer.
  return [headers, ...body].map((r) => r.map((c) => `"${c.replace(/"/g, '""')}"`).join(',')).join('\n') + '\n';
}

/** Longest text an Excel cell can hold. */
export const XLSX_CELL_LIMIT = 32767;

export interface XlsxExportOptions {
  /** Columns written as real numbers when the value is one. Everything else stays text (barcodes, SKUs). */
  numeric?: string[];
  /** Columns hidden when no row uses them. They stay in the file, so the import still reads them. */
  hideWhenEmpty?: string[];
  /** Column widths by header (default 16). */
  widths?: Record<string, number>;
  /** Columns that stay on screen while scrolling right. */
  frozenColumns?: number;
  /** HTML columns to show as readable text, under a new heading the import also accepts. */
  plainText?: Record<string, string>;
  /** Adds a first "S.No" column, numbering the rows that have a value in this column. The import ignores it. */
  serialBy?: string;
}

/** Room for a few lines of a description without making the rows huge. */
const TEXT_ROW_HEIGHT = 62;

function prepare(headers: string[], rows: string[][], opts: XlsxExportOptions) {
  const plain = opts.plainText ?? {};
  const out = rows.map((r) => headers.map((h, i) => (plain[h] ? htmlToPlain(r[i]) : r[i])));
  const names = headers.map((h) => plain[h] ?? h);
  const by = opts.serialBy ? headers.indexOf(opts.serialBy) : -1;
  if (by < 0) return { headers: names, rows: out, textColumns: Object.values(plain) };
  let n = 0;
  return { headers: ['S.No', ...names], rows: out.map((r) => [r[by] ? String(++n) : '', ...r]), textColumns: Object.values(plain) };
}

/**
 * A readable Excel export: one short row per record, frozen headings, no wrapped text. Same headers as the
 * CSV export, so the file can be edited and uploaded again. A text too long for an Excel cell is left EMPTY
 * (an empty cell means "leave unchanged" on import); writing it cut short would cut it in the store too.
 */
export async function buildXlsxExport(sourceHeaders: string[], sourceRows: string[][], opts: XlsxExportOptions = {}): Promise<Buffer> {
  const { headers, rows, textColumns } = prepare(sourceHeaders, sourceRows, opts);
  const numeric = new Set([...(opts.numeric ?? []), 'S.No']);
  const wrapped = new Set(textColumns);
  const hide = new Set(opts.hideWhenEmpty ?? []);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Products', { views: [{ state: 'frozen', xSplit: opts.frozenColumns ?? 0, ySplit: 1 }] });
  ws.columns = headers.map((h, i) => ({
    header: h,
    width: opts.widths?.[h] ?? (h === 'S.No' ? 7 : 16),
    hidden: hide.has(h) && !rows.some((r) => r[i]),
    style: { ...(numeric.has(h) ? {} : { numFmt: '@' }), alignment: { vertical: 'top' as const, wrapText: wrapped.has(h) } },
  }));
  let tooLong = 0;
  for (const r of rows) {
    const cells = headers.map((h, i) => {
      const text = String(r[i] ?? '').replace(/\r\n?/g, '\n');
      if (text.length > XLSX_CELL_LIMIT) {
        tooLong++;
        return null;
      }
      if (text === '') return null;
      return numeric.has(h) && /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : text;
    });
    ws.addRow(cells).height = wrapped.size ? TEXT_ROW_HEIGHT : 18;
  }
  const head = ws.getRow(1);
  head.height = 22;
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.eachCell((c) => {
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F2937' } };
    c.alignment = { vertical: 'middle' };
  });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: rows.length + 1, column: headers.length } };
  if (tooLong) {
    const note = wb.addWorksheet('Note');
    note.getColumn(1).width = 100;
    note.addRow([`${tooLong} text(s) are too long for Excel and were left empty. Empty cells are not changed on import.`]);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** Excel template: sheet 1 = header + example row, sheet 2 = what each column means. JSON with base64 (the web client unwraps JSON only). */
export async function buildXlsxTemplatePayload(filename: string, columns: BulkColumn[]) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Products');
  ws.addRow(columns.map((c) => c.key)).font = { bold: true };
  ws.addRow(columns.map((c) => c.example ?? ''));
  columns.forEach((c, i) => { ws.getColumn(i + 1).width = Math.min(40, Math.max(14, c.key.length + 4)); });
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  const info = wb.addWorksheet('Columns');
  info.addRow(['Column', 'Required', 'What to put here', 'Example']).font = { bold: true };
  for (const c of columns) info.addRow([c.key, c.required ? 'yes' : '', c.description ?? '', c.example ?? '']);
  info.getColumn(1).width = 28; info.getColumn(3).width = 90; info.getColumn(4).width = 30;
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  return { success: true, data: { filename, xlsxBase64: buf.toString('base64') } };
}
