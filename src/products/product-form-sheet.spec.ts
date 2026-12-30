import ExcelJS from 'exceljs';
import { parseCsv } from '../analytics/utils/csv.util';
import { readUploadedTable } from '../common/bulk-import/bulk-xlsx.util';
import { buildFormSheet } from '../common/bulk-import/form-sheet';
import { PRODUCT_IMPORT_COLUMNS } from './product-bulk-import';
import { buildFormSheetData, expandSpecColumns, FORM_HELP } from './product-form-sheet';

const headers = PRODUCT_IMPORT_COLUMNS.map((c) => c.key);
const row = (cells: Record<string, string>) => headers.map((h) => cells[h] ?? '');
const data = buildFormSheetData({
  headers,
  rows: [row({ Handle: 'book', Title: 'Book', 'Body (HTML)': '<p>Hello</p>', 'Variant SKU': 'B1', 'Variant Price': '50', 'Variant Inventory Policy': 'continue', 'Spec 1 Name': 'Author', 'Spec 1 Value': 'Ali' })],
  productIds: ['64b000000000000000000001'],
  storeOrigin: 'https://shop.test',
  categories: ['Books'],
  specNames: ['Author', 'Pages'],
});

describe('Excel product form', () => {
  it('gives every editable heading a column the import understands', () => {
    const known = new Set(PRODUCT_IMPORT_COLUMNS.flatMap((c) => [c.key, ...(c.aliases ?? [])]));
    const unknown = data.columns.map((c) => c.header).filter((h) => !known.has(h) && !h.startsWith('Spec: '));
    expect(unknown).toEqual(['S.No', 'Product ID', 'Store Link']);
  });

  it('reads back what it wrote, with specs as columns and identity columns locked', async () => {
    const buffer = await buildFormSheet(data.columns, data.rows, FORM_HELP);
    const back = parseCsv(await readUploadedTable({ buffer, originalname: 'p.xlsx' }))[0];
    expect(back).toMatchObject({ 'S.No': '1', 'Product Name': 'Book', 'Product ID': '64b000000000000000000001', Description: 'Hello', Price: '50', 'Sell when out of stock': 'yes', 'Spec: Author': 'Ali', 'Spec: Pages': '', 'Store Link': 'https://shop.test/product/book' });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer as any);
    const ws = wb.worksheets[0];
    const column = (name: string) => data.columns.findIndex((c) => c.header === name) + 1;
    expect(ws.getCell(2, column('Product ID')).protection?.locked).not.toBe(false);
    expect(ws.getCell(2, column('Price')).protection?.locked).toBe(false);
  });

  it('turns "Spec: X" columns into name / value pairs and leaves other files alone', () => {
    const out = parseCsv(expandSpecColumns('Title,Spec: Author,Spec: Pages\n"Book","Ali",""\n'))[0];
    expect(out).toMatchObject({ Title: 'Book', 'Spec 1 Name': 'Author', 'Spec 1 Value': 'Ali', 'Spec 2 Name': '' });
    expect(expandSpecColumns('Title\nBook\n')).toBe('Title\nBook\n');
  });
});
