import ExcelJS from 'exceljs';
import { parseCsv } from '../../analytics/utils/csv.util';
import { buildXlsxExport, readUploadedTable, XLSX_CELL_LIMIT } from './bulk-xlsx.util';

const read = async (buffer: Buffer) => parseCsv(await readUploadedTable({ buffer, originalname: 'p.xlsx' }));

describe('Excel export and re-upload', () => {
  it('keeps emoji and Urdu intact wherever a long file is cut into pieces', async () => {
    for (const pad of [0, 1, 2, 3]) {
      const rows = Array.from({ length: 40 }, (_, i) => ['a'.repeat(pad) + '📖اردو x '.repeat(400) + i]);
      const back = await read(await buildXlsxExport(['Body (HTML)'], rows));
      expect(back.map((r) => r['Body (HTML)'])).toEqual(rows.map((r) => r[0]));
    }
  });

  it('keeps values the importer depends on, including "-Collection" and long barcodes', async () => {
    const headers = ['Collections', 'Variant Barcode', 'Variant Price'];
    const back = await read(await buildXlsxExport(headers, [['-Summer Sale', '9789695862015', '1040']], { numeric: ['Variant Price'] }));
    expect(back[0]).toEqual({ Collections: '-Summer Sale', 'Variant Barcode': '9789695862015', 'Variant Price': '1040' });
  });

  it('leaves a text too long for Excel empty instead of cutting it', async () => {
    const back = await read(await buildXlsxExport(['Title', 'Body (HTML)'], [['Book', 'x'.repeat(XLSX_CELL_LIMIT + 1)]]));
    expect(back[0]).toEqual({ Title: 'Book', 'Body (HTML)': '' });
  });

  it('hides a rarely used column only while no row uses it', async () => {
    const buffer = await buildXlsxExport(['Title', 'Video URL', 'Tab 1 Title'], [['Book', '', 'Size']], {
      hideWhenEmpty: ['Video URL', 'Tab 1 Title'],
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer as any);
    const ws = wb.worksheets[0];
    expect([1, 2, 3].map((n) => !!ws.getColumn(n).hidden)).toEqual([false, true, false]);
  });
});
