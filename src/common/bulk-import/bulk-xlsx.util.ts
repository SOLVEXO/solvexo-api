import { BadRequestException } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { toCsv } from '../../analytics/utils/csv.util';
import { BulkColumn, readUploadedCsv } from './bulk-import.util';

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
    await wb.xlsx.load(file.buffer as any);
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
  return toCsv(headers, body) + '\n';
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
