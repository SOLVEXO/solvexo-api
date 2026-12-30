/* eslint-disable prettier/prettier */
import { PRODUCT_IMPORT_COLUMNS, PRODUCT_SPEC_PAIRS } from './product-bulk-import';

/**
 * Product export in the SAME format the product import reads (Shopify-style: one row per VARIANT,
 * headers = the import's own column names), so "Export, edit in Excel, Import again" round-trips.
 * Physical products only (the import refuses other types; digital products have their own template).
 *
 * The product's details sit on the FIRST row of its handle; later rows carry only the variant cells,
 * exactly as the import expects. Pure function: the service gathers the data.
 */
export interface ProductExportInput {
  products: any[];
  variantsByProduct: Map<string, any[]>;
  /** category / subcategory / supplier / shipping profile id -> name */
  nameById: Map<string, string>;
  /** product id -> names of the MANUAL collections that contain it */
  collectionsByProduct: Map<string, string[]>;
  /** product id -> filled specs in field order */
  specsByProduct: Map<string, { name: string; value: string }[]>;
  /** Cost per item is margin data: only written when the person may see it. */
  includeCost?: boolean;
}

/** How the Excel version of this export looks. */
export const PRODUCT_XLSX_LAYOUT = {
  frozenColumns: 3,
  serialBy: 'Title',
  plainText: { 'Body (HTML)': 'Description' } as Record<string, string>,
  numeric: ['Variant Price', 'Variant Compare At Price', 'Variant Inventory Qty', 'Variant Cost per item', 'Variant Length (cm)', 'Variant Width (cm)', 'Variant Height (cm)', 'Variant Weight'],
  widths: {
    Handle: 22, Title: 46, Description: 90, 'Product Category': 20, Subcategory: 18, Collections: 36, Tags: 20, 'Short Description': 40,
    'Variant SKU': 18, 'Variant Barcode': 18, 'Image Src': 40, 'Image Alt Text': 30, 'SEO Title': 36, 'SEO Description': 44,
  } as Record<string, number>,
  // Rarely used columns are hidden while empty; the everyday ones stay visible so they can be filled in.
  hideWhenEmpty: [
    'Published', 'Variant Country of Origin', 'Variant HS Code', 'Variant Customs Description', 'Variant Video', 'Variant Image', 'Shipping Profile',
    'Tab 1 Title', 'Tab 1 Content', 'Tab 2 Title', 'Tab 2 Content', 'Video URL', 'More Video URLs',
    ...[2, 3, 4, 5, 6].flatMap((n) => [`Option${n} Name`, `Option${n} Value`]),
    ...[7, 8, 9, 10].flatMap((n) => [`Spec ${n} Name`, `Spec ${n} Value`]),
  ],
};

const slugify = (s: string) => String(s ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const UNIT_SHORT: Record<string, string> = { kg: 'kg', kilogram: 'kg', kilograms: 'kg', g: 'g', gram: 'g', grams: 'g', lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb', oz: 'oz', ounce: 'oz', ounces: 'oz' };
/** "0.5 kg" -> number + unit cells; a value that is not in that form is kept as typed in the weight cell. */
export function splitWeight(raw: unknown): { weight: string; unit: string } {
  const text = String(raw ?? '').trim();
  const m = /^([\d.]+)\s*([a-z]+)?$/i.exec(text);
  if (!m) return { weight: text, unit: '' };
  if (!m[2]) return { weight: m[1], unit: '' };
  const unit = UNIT_SHORT[m[2].toLowerCase()];
  return unit ? { weight: m[1], unit } : { weight: text, unit: '' };
}
const num = (v: unknown) => (v === null || v === undefined || v === '' ? '' : String(v));

export function buildProductExport(input: ProductExportInput): { headers: string[]; rows: string[][] } {
  const headers = PRODUCT_IMPORT_COLUMNS.map((c) => c.key);
  const rows: string[][] = [];
  const nameOf = (id: unknown) => (id ? input.nameById.get(String(id)) ?? '' : '');

  for (const product of input.products) {
    if (product.type && product.type !== 'physical') continue;
    const pid = String(product._id);
    const handle = String(product.slug || slugify(product.name) || pid);
    const all = input.variantsByProduct.get(pid) ?? [];
    // Default variant first: it carries the product on re-import, as it did on creation.
    const variants = [...all].sort((a, b) => Number(!!b.isDefault) - Number(!!a.isDefault));
    if (!variants.length) variants.push({}); // a product without variants still exports one row

    const specs = input.specsByProduct.get(pid) ?? [];
    const category = nameOf(product.categoryId) || (/^[a-f0-9]{24}$/i.test(String(product.categoryId ?? '')) ? '' : String(product.categoryId ?? ''));

    variants.forEach((v, i) => {
      const cells: Record<string, string> = {};
      cells['Handle'] = handle;
      if (i === 0) {
        cells['Title'] = String(product.name ?? '');
        cells['Body (HTML)'] = String(product.description ?? '');
        cells['Product Category'] = category;
        cells['Subcategory'] = nameOf(product.subCategoryId);
        cells['Collections'] = (input.collectionsByProduct.get(pid) ?? []).join('; ');
        cells['Tags'] = (product.tags ?? []).join('; ');
        cells['Status'] = product.status === 'inactive' ? 'archived' : String(product.status ?? '');
        cells['Vendor'] = String(product.vendor ?? '');
        cells['Supplier'] = nameOf(product.supplierId);
        cells['Shipping Profile'] = nameOf(product.shippingProfileId);
        cells['Short Description'] = String(product.shortDescription ?? '');
        cells['SEO Title'] = String(product.seo?.metaTitle ?? '');
        cells['SEO Description'] = String(product.seo?.metaDescription ?? '');
        const altByUrl = new Map<string, string>((product.imageAlts ?? []).map((a: any) => [String(a.url), String(a.alt ?? '')]));
        const alts = (product.images ?? []).map((u: string) => altByUrl.get(u) ?? '');
        cells['Image Alt Text'] = alts.some((a: string) => a) ? alts.join(' | ') : '';
        cells['Image Src'] = (product.images ?? []).join('; ');
        cells['Video URL'] = String(product.videoUrl ?? '');
        cells['More Video URLs'] = (product.moreVideos ?? []).join(' | ');
        (product.tabs ?? []).slice(0, 2).forEach((t: any, n: number) => {
          cells[`Tab ${n + 1} Title`] = String(t?.title ?? '');
          cells[`Tab ${n + 1} Content`] = String(t?.content ?? '');
        });
        specs.slice(0, PRODUCT_SPEC_PAIRS).forEach((s, n) => {
          cells[`Spec ${n + 1} Name`] = s.name;
          cells[`Spec ${n + 1} Value`] = s.value;
        });
      }
      (v.options ?? []).slice(0, 6).forEach((o: any, n: number) => {
        cells[`Option${n + 1} Name`] = String(o?.name ?? '');
        cells[`Option${n + 1} Value`] = String(o?.value ?? '');
      });
      cells['Variant SKU'] = String(v.sku ?? '');
      cells['Variant Barcode'] = String(v.barcode ?? '');
      cells['Variant Cost per item'] = input.includeCost ? num(v.costPrice) : '';
      cells['Variant Price'] = num(v.price);
      cells['Variant Compare At Price'] = num(v.compareAtPrice);
      cells['Variant Inventory Qty'] = v.unlimitedStock ? '' : num(v.stock);
      cells['Variant Inventory Policy'] = v._id ? (v.allowBackorder ? 'continue' : 'deny') : '';
      const w = splitWeight(v.shippingWeight);
      cells['Variant Weight'] = w.weight;
      cells['Variant Weight Unit'] = w.unit;
      cells['Variant Length (cm)'] = num(v.length);
      cells['Variant Width (cm)'] = num(v.width);
      cells['Variant Height (cm)'] = num(v.height);
      cells['Variant Country of Origin'] = String(v.countryOfOrigin ?? '');
      cells['Variant HS Code'] = String(v.hsCode ?? '');
      cells['Variant Customs Description'] = String(v.customsDescription ?? '');
      cells['Variant Taxable'] = v._id ? (v.taxable === false ? 'no' : 'yes') : '';
      cells['Variant Video'] = String(v.videoUrl ?? '');
      cells['Variant Image'] = (v.images ?? []).join('; ');
      rows.push(headers.map((h) => cells[h] ?? ''));
    });
  }
  return { headers, rows };
}
