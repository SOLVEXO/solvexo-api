import ExcelJS from 'exceljs';
import { parseCsv } from '../../analytics/utils/csv.util';
import { buildXlsxExport, readUploadedTable } from './bulk-xlsx.util';
import { descriptionFromCell, htmlToPlain, sameDescription } from './description-text';

const saved = '<h2 style="text-align: center;">My Book &amp; Me</h2>\n<p>First <b>line</b><br>Second&nbsp;line</p>\n<ul><li>Pages: 32</li></ul>';
const plain = 'My Book & Me\nFirst line\nSecond line\n• Pages: 32';

describe('description as readable text', () => {
  it('drops the tags and keeps the lines', () => {
    expect(htmlToPlain(saved)).toBe(plain);
  });

  it('treats the untouched plain text as unchanged, and a real edit as a change', () => {
    expect(sameDescription(plain, saved)).toBe(true);
    expect(sameDescription(saved, saved)).toBe(true);
    expect(sameDescription(`${plain}\nNew line`, saved)).toBe(false);
  });

  it('saves edited text as paragraphs, escaped', () => {
    expect(descriptionFromCell('A < B\nSecond', saved)).toBe('<p>A &lt; B</p><p>Second</p>');
    expect(descriptionFromCell('just text', 'old text')).toBe('just text');
  });

  it('exports numbered products without tags, and re-upload sees no change', async () => {
    const buffer = await buildXlsxExport(
      ['Handle', 'Title', 'Body (HTML)'],
      [['a', 'Book A', saved], ['a', '', ''], ['b', 'Book B', saved]],
      { serialBy: 'Title', plainText: { 'Body (HTML)': 'Description' } },
    );
    const back = parseCsv(await readUploadedTable({ buffer, originalname: 'p.xlsx' }));
    expect(back.map((r) => r['S.No'])).toEqual(['1', '', '2']);
    expect(back[0]['Description']).not.toContain('<');
    expect(sameDescription(back[0]['Description'], saved)).toBe(true);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer as any);
    expect(wb.worksheets[0].getCell('A1').value).toBe('S.No');
  });
});
