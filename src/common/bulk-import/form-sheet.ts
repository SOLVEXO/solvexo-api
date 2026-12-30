import ExcelJS from 'exceljs';
import './xlsx-emoji-fix';
import { XLSX_CELL_LIMIT } from './bulk-xlsx.util';

export interface FormColumn {
  header: string;
  width: number;
  /** Heading background (ARGB). */
  color: string;
  wrap?: boolean;
  numeric?: boolean;
  hideWhenEmpty?: boolean;
  /** Dropdown values. */
  list?: string[];
  /** 'always' = never editable; 'existing' = locked on exported rows, editable on rows added below. */
  lock?: 'always' | 'existing';
}

const GREY = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFF3F4F6' } };

/** An Excel sheet meant to be filled in like a form: coloured headings, dropdowns, locked identity columns. */
export async function buildFormSheet(columns: FormColumn[], rows: string[][], help: [string, string][]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Products', { views: [{ state: 'frozen', xSplit: 2, ySplit: 1 }] });
  ws.columns = columns.map((c, i) => ({
    header: c.header,
    width: c.width,
    hidden: !!c.hideWhenEmpty && !rows.some((r) => r[i]),
    style: {
      ...(c.numeric ? {} : { numFmt: '@' }),
      alignment: { vertical: 'top' as const, wrapText: !!c.wrap },
      protection: { locked: c.lock === 'always' },
    },
  }));

  // Dropdown values live on their own hidden sheet, so a long category list works.
  const lists = wb.addWorksheet('Lists', { state: 'hidden' });
  const listRange = new Map<number, string>();
  columns.forEach((c, i) => {
    if (!c.list?.length) return;
    const col = listRange.size + 1;
    c.list.forEach((value, n) => (lists.getCell(n + 1, col).value = value));
    const letter = lists.getColumn(col).letter;
    listRange.set(i, `Lists!$${letter}$1:$${letter}$${c.list.length}`);
  });

  let tooLong = 0;
  for (const r of rows) {
    const row = ws.addRow(
      columns.map((c, i) => {
        const text = String(r[i] ?? '').replace(/\r\n?/g, '\n');
        if (text.length > XLSX_CELL_LIMIT) {
          tooLong++;
          return null;
        }
        if (text === '') return null;
        return c.numeric && /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : text;
      }),
    );
    row.height = 48;
    columns.forEach((c, i) => {
      const cell = row.getCell(i + 1);
      const range = listRange.get(i);
      if (range) cell.dataValidation = { type: 'list', allowBlank: true, formulae: [range] };
      if (c.lock) {
        cell.style = { ...cell.style, fill: GREY, protection: { locked: true } };
      }
    });
  }

  const head = ws.getRow(1);
  head.height = 32;
  columns.forEach((c, i) => {
    const cell = head.getCell(i + 1);
    cell.style = {
      font: { bold: true, color: { argb: 'FFFFFFFF' } },
      fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: c.color } },
      alignment: { vertical: 'middle', wrapText: true },
      protection: { locked: true },
    };
  });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: rows.length + 1, column: columns.length } };
  // No password: it only stops a slip of the hand on the identity columns.
  await ws.protect('', { selectLockedCells: true, selectUnlockedCells: true, formatColumns: true, formatRows: true, autoFilter: true });

  const guide = wb.addWorksheet('How to fill');
  guide.getColumn(1).width = 24;
  guide.getColumn(2).width = 90;
  for (const [name, text] of help) guide.addRow([name, text]).alignment = { vertical: 'top', wrapText: true };
  guide.getColumn(1).font = { bold: true };
  if (tooLong) guide.addRow(['Note', `${tooLong} text(s) are too long for Excel and were left empty.`]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
