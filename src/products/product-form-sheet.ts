import { FormColumn } from '../common/bulk-import/form-sheet';
import { htmlToPlain } from '../common/bulk-import/description-text';
import { detectDelimiter, parseCsv } from '../analytics/utils/csv.util';

/**
 * The Excel product file: the same data as the CSV export, laid out like the product edit form.
 * Every heading here is also accepted by the import (see the aliases below).
 */

const COLOR = {
  locked: 'FF6B7280', basic: 'FF1F2937', category: 'FF5B21B6', price: 'FF065F46', shipping: 'FF92400E',
  photo: 'FF1E40AF', option: 'FF9D174D', google: 'FF0F766E', spec: 'FF7C2D12',
};

type Group = keyof typeof COLOR;
type Spec = [group: Group, header: string, source: string | null, width: number, extra?: Partial<FormColumn>];

const LAYOUT: Spec[] = [
  ['locked', 'S.No', null, 7, { lock: 'always', numeric: true }],
  ['basic', 'Product Name', 'Title', 46, { wrap: true }],
  ['locked', 'Product ID', null, 27, { lock: 'always' }],
  ['locked', 'Code (SKU)', 'Variant SKU', 18, { lock: 'existing' }],
  ['locked', 'Web Address', 'Handle', 30, { lock: 'existing' }],
  ['locked', 'Store Link', null, 40, { lock: 'always' }],
  ['basic', 'Status', 'Status', 11, { list: ['active', 'draft', 'archived'] }],
  ['basic', 'Short Description', 'Short Description', 36, { wrap: true }],
  ['basic', 'Description', 'Body (HTML)', 80, { wrap: true }],
  ['basic', 'Tab 1 Title', 'Tab 1 Title', 16],
  ['basic', 'Tab 1 Text', 'Tab 1 Content', 30],
  ['basic', 'Tab 2 Title', 'Tab 2 Title', 16],
  ['basic', 'Tab 2 Text', 'Tab 2 Content', 30],
  ['category', 'Category', 'Product Category', 22],
  ['category', 'Sub Category', 'Subcategory', 20],
  ['category', 'Collections', 'Collections', 36, { wrap: true }],
  ['category', 'Tags', 'Tags', 20],
  ['price', 'Price', 'Variant Price', 11, { numeric: true }],
  ['price', 'Old Price', 'Variant Compare At Price', 11, { numeric: true }],
  ['price', 'Cost (hidden from buyers)', 'Variant Cost per item', 14, { numeric: true }],
  ['price', 'Charge Tax', 'Variant Taxable', 11, { list: ['yes', 'no'] }],
  ['shipping', 'Stock', 'Variant Inventory Qty', 10, { numeric: true, lock: 'existing' }],
  ['shipping', 'Sell when out of stock', 'Variant Inventory Policy', 14, { list: ['yes', 'no'] }],
  ['shipping', 'Barcode (ISBN)', 'Variant Barcode', 18],
  ['shipping', 'Weight', 'Variant Weight', 10, { numeric: true }],
  ['shipping', 'Weight Unit', 'Variant Weight Unit', 11, { list: ['kg', 'g', 'lb', 'oz'] }],
  ['shipping', 'Length (cm)', 'Variant Length (cm)', 12, { numeric: true }],
  ['shipping', 'Width (cm)', 'Variant Width (cm)', 12, { numeric: true }],
  ['shipping', 'Height (cm)', 'Variant Height (cm)', 12, { numeric: true }],
  ['shipping', 'Country of Origin', 'Variant Country of Origin', 13],
  ['shipping', 'HS Code', 'Variant HS Code', 12],
  ['shipping', 'Customs Description', 'Variant Customs Description', 24],
  ['shipping', 'Shipping Profile', 'Shipping Profile', 18],
  ['shipping', 'Supplier', 'Supplier', 18],
  ['shipping', 'Brand / Vendor', 'Vendor', 18],
  ['shipping', 'Minimum Quantity', 'Minimum Quantity', 12, { numeric: true }],
  ['shipping', 'Maximum Quantity', 'Maximum Quantity', 12, { numeric: true }],
  ['shipping', 'Quantity Step', 'Quantity Step', 11, { numeric: true }],
  ['shipping', 'Pre-order Date', 'Pre-order Date', 15],
  ['shipping', 'Complementary Products', 'Complementary Products', 30, { wrap: true }],
  ['photo', 'Photo Links', 'Image Src', 40],
  ['photo', 'Photo Description', 'Image Alt Text', 26],
  ['photo', 'Video Link', 'Video URL', 26],
  ['photo', 'More Videos', 'More Video URLs', 26],
  ...[1, 2, 3, 4, 5, 6].flatMap((n): Spec[] => [
    ['option', `Option ${n} Name`, `Option${n} Name`, 14, { hideWhenEmpty: n > 2 }],
    ['option', `Option ${n} Value`, `Option${n} Value`, 14, { hideWhenEmpty: n > 2 }],
  ]),
  ['option', 'Option Photo Links', 'Variant Image', 30],
  ['option', 'Option Video', 'Variant Video', 26],
  ['google', 'Google Title', 'SEO Title', 34],
  ['google', 'Google Description', 'SEO Description', 44],
];

/** Extra heading names the import accepts for a column: the ones used in the sheet above. */
export const FORM_ALIASES: Record<string, string[]> = LAYOUT.reduce(
  (all, [, header, source]) => (source && header !== source ? { ...all, [source]: [header] } : all),
  {} as Record<string, string[]>,
);

export interface FormSheetInput {
  headers: string[];
  rows: string[][];
  /** Product of each row, same order as `rows`. */
  productIds: string[];
  storeOrigin: string;
  categories: string[];
  /** Names of the store's product fields: each gets its own column, filled or not. */
  specNames: string[];
}

export function buildFormSheetData(input: FormSheetInput) {
  const at = new Map(input.headers.map((h, i) => [h, i]));
  const cell = (row: string[], key: string) => row[at.get(key) ?? -1] ?? '';
  const specsOf = input.rows.map((row) => {
    const found = new Map<string, string>();
    for (let n = 1; at.has(`Spec ${n} Name`); n++) {
      const name = cell(row, `Spec ${n} Name`);
      if (name) found.set(name, cell(row, `Spec ${n} Value`));
    }
    return found;
  });
  const specNames = [...new Set([...input.specNames, ...specsOf.flatMap((m) => [...m.keys()])])];

  const columns: FormColumn[] = [
    ...LAYOUT.map(([group, header, , width, extra]) => ({
      header, width, color: COLOR[group], ...extra,
      ...(header === 'Category' ? { list: input.categories } : {}),
    })),
    ...specNames.map((name) => ({ header: `Spec: ${name}`, width: 24, color: COLOR.spec })),
  ];

  let serial = 0;
  const rows = input.rows.map((row, i) => {
    const first = !!cell(row, 'Title');
    const handle = cell(row, 'Handle');
    const values = LAYOUT.map(([, header, source]) => {
      if (header === 'S.No') return first ? String(++serial) : '';
      if (header === 'Product ID') return input.productIds[i] ?? '';
      if (header === 'Store Link') return first ? `${input.storeOrigin}/product/${handle}` : '';
      const value = cell(row, source as string);
      if (source === 'Body (HTML)') return htmlToPlain(value);
      if (source === 'Variant Inventory Policy') return value === 'continue' ? 'yes' : value === 'deny' ? 'no' : value;
      return value;
    });
    return [...values, ...specNames.map((name) => specsOf[i].get(name) ?? '')];
  });
  return { columns, rows };
}

export const FORM_HELP: [string, string][] = [
  ['Grey headings', 'The website uses these to know which product is which. Do not change them.'],
  ['Empty cell', 'Nothing changes. It does not delete the old value.'],
  ['Status', 'active = visible in the store, draft = not ready, archived = hidden.'],
  ['Category', 'Choose from the list.'],
  ['Collections', 'Separate several with ;   Put - before a name to take the product out.'],
  ['Stock', 'Only for new products. Change stock of existing products in Inventory.'],
  ['Pre-order Date', 'A date like 2027-03-15, or yes, or no to switch it off.'],
  ['Spec: ...', 'Product details. To add a new one, add a column with a heading such as  Spec: Author'],
  ['New product', 'Add a row at the bottom. Fill at least Product Name and Price.'],
];

/** "Spec: Author" columns become the "Spec N Name / Value" pairs the import engine reads. */
export function expandSpecColumns(text: string): string {
  const rows = parseCsv(text, detectDelimiter(text));
  const headers = rows.length ? Object.keys(rows[0]) : [];
  const named = headers.filter((h) => /^spec\s*:\s*\S/i.test(h));
  if (!named.length) return text;
  const pairs = Array.from({ length: 10 }, (_, i) => [`Spec ${i + 1} Name`, `Spec ${i + 1} Value`]);
  const kept = [...headers.filter((h) => !named.includes(h) && !/^spec \d+ (name|value)$/i.test(h)), ...pairs.flat()];
  const out = rows.map((row) => {
    const specs = pairs.map(([n, v]) => [row[n] ?? '', row[v] ?? '']).filter(([n, v]) => n || v);
    for (const h of named) if (row[h]) specs.push([h.replace(/^spec\s*:\s*/i, ''), row[h]]);
    // More than ten filled: make the row fail loudly (a name without a value) instead of dropping one.
    const fitted = specs.length > 10 ? [...specs.slice(0, 9), [specs[9][0], '']] : specs;
    const values: Record<string, string> = { ...row };
    pairs.forEach(([n, v], i) => {
      values[n] = fitted[i]?.[0] ?? '';
      values[v] = fitted[i]?.[1] ?? '';
    });
    return kept.map((h) => values[h] ?? '');
  });
  return [kept, ...out].map((r) => r.map((c) => `"${c.replace(/"/g, '""')}"`).join(',')).join('\n') + '\n';
}
