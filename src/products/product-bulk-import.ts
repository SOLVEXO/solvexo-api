/* eslint-disable prettier/prettier */
import {
  BulkColumn,
  BulkRowError,
  parseBoolCell,
  parseEnumCell,
  parseListCell,
  parseNumberCell,
  runBulkImport,
} from '../common/bulk-import/bulk-import.util';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { parseCustomsInput } from '../shipping-rates/customs.util';
import { descriptionFromCell, sameDescription } from '../common/bulk-import/description-text';
import { normalizeShortDescription, normalizeProductTabs, normalizeVideoUrl, normalizeMoreVideos, normalizeBarcode, IMAGE_ALT_MAX } from './product-input.util';
import { SEO_LIMITS } from '../seo/seo-limits';
import { assertValueMatchesType } from '../metafields/metafields.service';
import { expandSpecColumns, FORM_ALIASES } from './product-form-sheet';

/**
 * Product import, Shopify-style ("Import products"): one row per VARIANT. Rows with the same Handle are one
 * product with several variants (Option1–3 Name/Value). The first row of a handle carries the product's details;
 * later rows of that handle only need the variant cells. A row whose Variant SKU already exists in the store
 * UPDATES that variant (non-blank cells only; stock is never changed here).
 *
 * Every row stands on its own, as the bulk-import engine expects: a bad row fails that row and the rest are
 * still imported. Rows run strictly in order, so a handle's first row creates the product and the next rows add
 * their variants to it.
 *
 * Older files keep working: the previous column names (Name, Price, SKU, Description, Category, Image URL,
 * Stock, Weight, Charge Tax, Length (cm) …) are accepted as aliases, and a row without a Handle is its own product.
 */

/** One import file: up to 5000 rows / 10 MB. Files above the sync size run as a background job (see the import controller). */
export const PRODUCT_IMPORT_MAX_ROWS = 5000;
export const PRODUCT_IMPORT_SYNC_MAX_ROWS = 500;
export const PRODUCT_IMPORT_MAX_BYTES = 10 * 1024 * 1024;
export const PRODUCT_SPEC_PAIRS = 10;
export const MAX_VARIANTS_PER_PRODUCT = 100;

const BASE_IMPORT_COLUMNS: BulkColumn[] = [
  { key: 'Handle', description: 'Groups rows into one product: rows with the same Handle are variants of one product. The first row of a handle carries the product details; later rows need only the Option and Variant cells. Matches an existing product whose URL handle is the same. Blank = each row is its own product.', example: 'classic-cotton-tee' },
  { key: 'Title', required: true, aliases: ['Name'], description: 'Product name (required on the first row of a new product).', example: 'Classic Cotton T-Shirt' },
  { key: 'Body (HTML)', aliases: ['Description'], description: 'Product description. Defaults to the name when blank.', example: '<p>Soft everyday tee</p>' },
  { key: 'Product Category', aliases: ['Category'], description: "Name of one of your store's active categories (case-insensitive). Blank uses the store's default/first category.", example: 'Clothing' },
  { key: 'Tags', description: 'Separate tags with a semicolon (;).', example: 'summer;cotton' },
  { key: 'Status', description: 'active, draft or archived. Blank = draft for new products.', example: 'active' },
  { key: 'Published', description: 'TRUE = active, FALSE = draft (used when Status is blank).', example: '' },
  { key: 'Option1 Name', description: 'First option name, e.g. Size. Every variant of a product uses the same option names.', example: 'Size' },
  { key: 'Option1 Value', description: 'First option value, e.g. S.', example: 'S' },
  { key: 'Option2 Name', description: 'Second option name, e.g. Color. Optional.', example: 'Color' },
  { key: 'Option2 Value', description: 'Second option value.', example: 'Red' },
  { key: 'Option3 Name', description: 'Third option name. Optional.', example: '' },
  { key: 'Option3 Value', description: 'Third option value.', example: '' },
  { key: 'Option4 Name', description: 'Fourth option name. Optional.', example: '' },
  { key: 'Option4 Value', description: 'Fourth option value.', example: '' },
  { key: 'Option5 Name', description: 'Fifth option name. Optional.', example: '' },
  { key: 'Option5 Value', description: 'Fifth option value.', example: '' },
  { key: 'Option6 Name', description: 'Sixth option name. Optional.', example: '' },
  { key: 'Option6 Value', description: 'Sixth option value.', example: '' },
  { key: 'Variant SKU', aliases: ['SKU'], description: 'Unique per store. If a variant with this SKU already exists it is UPDATED (non-blank cells only). Blank = generated.', example: 'TEE-S-RED' },
  { key: 'Variant Price', required: true, aliases: ['Price'], description: 'Selling price in the store currency (required for new variants).', example: '24.99' },
  { key: 'Variant Compare At Price', aliases: ['Compare-at Price'], description: 'Original price shown struck through.', example: '29.99' },
  { key: 'Variant Inventory Qty', aliases: ['Stock'], description: 'Opening stock for NEW variants (whole number). Use the Stock import to change stock later.', example: '50' },
  { key: 'Variant Inventory Policy', description: 'deny = stop selling at zero stock, continue = allow backorders. Blank = deny for new variants.', example: 'deny' },
  { key: 'Variant Weight', aliases: ['Weight'], description: 'Shipping weight as text, e.g. "0.5 kg".', example: '0.5 kg' },
  { key: 'Variant Weight Unit', aliases: ['Weight Unit'], description: 'kg, g, lb or oz: the unit of Variant Weight when that cell is only a number (or write the unit inside Variant Weight, e.g. "500 g").', example: 'kg' },
  { key: 'Variant Length (cm)', aliases: ['Length (cm)'], description: 'Package length in cm, for live shipping rates.', example: '30' },
  { key: 'Variant Width (cm)', aliases: ['Width (cm)'], description: 'Package width in cm.', example: '20' },
  { key: 'Variant Height (cm)', aliases: ['Height (cm)'], description: 'Package height in cm.', example: '5' },
  { key: 'Variant Country of Origin', aliases: ['Country of Origin'], description: '2-letter ISO country code for customs, e.g. PK.', example: 'PK' },
  { key: 'Variant HS Code', aliases: ['HS Code'], description: 'Harmonized System code, 6 to 10 digits (dots allowed).', example: '6109.10' },
  { key: 'Variant Customs Description', aliases: ['Customs Description'], description: 'Short goods description for customs forms (max 200 characters).', example: 'Cotton t-shirt' },
  { key: 'Variant Taxable', aliases: ['Charge Tax'], description: 'yes / no — charge tax on this variant. Blank = yes for new variants.', example: 'yes' },
  { key: 'Image Src', aliases: ['Image URL'], description: 'https link(s) to product photos; separate several with a semicolon (;). The first one is also the photo of this row\'s variant unless Variant Image is set.', example: 'https://example.com/photo1.jpg' },
  { key: 'Variant Video', description: "Video shown when this variant is chosen (YouTube, Vimeo or an https link). Blank = the product's own video.", example: 'https://www.youtube.com/watch?v=abc123' },
  { key: 'Variant Image', description: 'https link(s) to the photos shown when this variant is chosen; separate several with a semicolon (;). They are also added to the product gallery.', example: 'https://example.com/red-1.jpg; https://example.com/red-2.jpg' },
  { key: 'Variant Barcode', aliases: ['Barcode'], description: 'Barcode (ISBN, UPC, GTIN...) of this variant. Unique per store. In Excel format the column as Text, or long numbers turn into 9.79E+12.', example: '9780201379624' },
  { key: 'Variant Cost per item', aliases: ['Cost per item'], description: 'What the item costs you (never shown to buyers). Needs the cost permission. Blank = unchanged.', example: '14.50' },
  { key: 'Subcategory', description: "Name of a subcategory inside the chosen Product Category (optional).", example: 'T-Shirts' },
  { key: 'Collections', description: 'Names of your manual collections; separate several with a semicolon (;). The product is added to them. Put a minus in front (-Summer Sale) to take it out of that collection.', example: 'Summer Sale; New Arrivals' },
  { key: 'Vendor', description: 'Brand / vendor name shown on the product (max 100 characters).', example: 'Ecostar' },
  { key: 'Supplier', description: 'Name of one of your suppliers (Inventory > Suppliers).', example: 'Acme Wholesale' },
  { key: 'Shipping Profile', description: 'Name of one of your shipping profiles.', example: 'Heavy items' },
  { key: 'Short Description', description: 'One or two lines shown under the price (max 500 characters).', example: 'Soft everyday tee in organic cotton' },
  { key: 'SEO Title', description: `Title shown in Google for this product (max ${SEO_LIMITS.title.max} characters). Blank = automatic "Name – Store".`, example: 'Classic Cotton T-Shirt | Ecostar' },
  { key: 'SEO Description', description: `Description shown in Google (max ${SEO_LIMITS.description.max} characters). Blank = the product description.`, example: 'Soft organic cotton tee, free delivery over 3000.' },
  { key: 'Image Alt Text', description: `Description of each photo for screen readers and Google, in the SAME order as Image Src, separated by | (leave a gap for a photo without one). Max ${IMAGE_ALT_MAX} characters each.`, example: 'Red tee on a hanger | Blue tee folded' },
  { key: 'Tab 1 Title', description: 'Title of an extra tab next to Description (max 40 characters).', example: 'Size guide' },
  { key: 'Tab 1 Content', description: 'Text of that tab (plain text or simple HTML).', example: 'S fits 36, M fits 38' },
  { key: 'Tab 2 Title', description: 'Title of a second extra tab.', example: 'Delivery' },
  { key: 'Tab 2 Content', description: 'Text of the second tab.', example: 'Ships in 2 to 3 days' },
  ...Array.from({ length: PRODUCT_SPEC_PAIRS }, (_, i) => i + 1).flatMap((n): BulkColumn[] => [
    { key: `Spec ${n} Name`, description: n === 1 ? 'A specification name shown in the product\'s Specifications table. Up to 10 pairs. A new name creates a shared field. Needs the Value too.' : `Name of specification ${n}.`, example: n === 1 ? 'Brand' : n === 2 ? 'Capacity' : '' },
    { key: `Spec ${n} Value`, description: n === 1 ? 'The value of that specification for this product (max 500 characters).' : `Value of specification ${n}.`, example: n === 1 ? 'Ecostar' : n === 2 ? '1.0 Ton' : '' },
  ]),
  { key: 'Video URL', description: 'https link to an uploaded video, or a YouTube / Vimeo link.', example: 'https://www.youtube.com/watch?v=...' },
  { key: 'More Video URLs', description: 'Up to 5 more video links, separated by | (they follow the first video in the gallery).', example: 'https://youtu.be/aaa | https://vimeo.com/123456' },
  { key: 'Minimum Quantity', description: 'Smallest quantity a buyer can order.', example: '' },
  { key: 'Maximum Quantity', description: 'Largest quantity a buyer can order.', example: '' },
  { key: 'Quantity Step', description: 'Order in steps of this number, e.g. 6.', example: '' },
  { key: 'Pre-order Date', description: 'A date (2027-03-15) or yes to take pre-orders, no to switch it off.', example: '' },
  { key: 'Complementary Products', description: 'Names of products that go well with this one; separate with a semicolon (;). Max 10.', example: '' },
];

/** The template's columns, each also accepting the heading the Excel export uses. */
export const PRODUCT_IMPORT_COLUMNS: BulkColumn[] = BASE_IMPORT_COLUMNS.map((c) =>
  FORM_ALIASES[c.key] ? { ...c, aliases: [...(c.aliases ?? []), ...FORM_ALIASES[c.key]] } : c,
);

/**
 * The beginner template ("Simple"): only the columns a seller needs for a first
 * bulk upload. The full 60-column template stays available as "Advanced".
 * A product with variants = several rows with the same Handle and different
 * Option values; a product without variants = one row with the option cells blank.
 */
export const SIMPLE_PRODUCT_IMPORT_COLUMNS: BulkColumn[] = [
  { key: 'Handle', description: 'Groups rows into one product. Rows with the same Handle are variants of one product; leave blank for a single product with no variants.', example: 'classic-cotton-tee' },
  { key: 'Title', required: true, aliases: ['Name'], description: 'Product name (required).', example: 'Classic Cotton T-Shirt' },
  { key: 'Body (HTML)', aliases: ['Description'], description: 'Product description. Defaults to the name when blank.', example: '<p>Soft everyday tee</p>' },
  { key: 'Product Category', aliases: ['Category'], description: "Name of one of your store's active categories. Blank uses the store's default category.", example: 'Clothing' },
  { key: 'Subcategory', description: 'Name of a subcategory inside the chosen category (optional).', example: 'T-Shirts' },
  { key: 'Collections', description: 'Names of your manual collections; separate several with a semicolon (;).', example: 'Summer Sale; New Arrivals' },
  { key: 'Tags', description: 'Separate tags with a semicolon (;).', example: 'summer;cotton' },
  { key: 'Status', description: 'active, draft or archived. Blank = draft.', example: 'active' },
  { key: 'Option1 Name', description: 'First option name, e.g. Size (leave blank for a product with no options).', example: 'Size' },
  { key: 'Option1 Value', description: 'First option value, e.g. S.', example: 'S' },
  { key: 'Option2 Name', description: 'Second option name, e.g. Color (optional).', example: 'Color' },
  { key: 'Option2 Value', description: 'Second option value (optional).', example: 'Red' },
  { key: 'Variant SKU', aliases: ['SKU'], description: 'Unique per store. An existing SKU is updated (blank cells unchanged). Blank = generated.', example: 'TEE-S-RED' },
  { key: 'Variant Price', required: true, aliases: ['Price'], description: 'Selling price (required for a new variant).', example: '24.99' },
  { key: 'Variant Inventory Qty', aliases: ['Stock'], description: 'Opening stock for NEW variants (whole number). Change stock later from Inventory > Import.', example: '50' },
  { key: 'Image Src', aliases: ['Image URL'], description: 'https product photo link(s); separate several with a semicolon (;).', example: 'https://example.com/photo1.jpg' },
];

export interface ProductImportDeps {
  repos: {
    storeModel: any;
    categoryModel: any;
    productModel: any;
    productVariantModel: any;
    metafieldDefinitionModel?: any;
    metafieldValueModel?: any;
    collectionModel?: any;
    supplierModel?: any;
    shippingProfileModel?: any;
  };
  addPhysicalProduct: (sellerId: string, body: any) => Promise<any>;
  /** Adds a variant to an existing product (the 2nd+ row of a handle). */
  addVariant?: (sellerId: string, productId: string, dto: any) => Promise<any>;
  editProduct: (sellerId: string, body: any) => Promise<any>;
  /** Called after a product's SEO text was written, so caches follow. */
  afterSeoWrite?: (productId: string) => void;
  updateVariant: (sellerId: string, productId: string, variantId: string, dto: any) => Promise<any>;
}

const STATUSES = ['active', 'draft', 'archived'] as const;
const INVENTORY_POLICIES = ['deny', 'continue'] as const;
const WEIGHT_UNITS = ['kg', 'g', 'lb', 'oz'] as const;
const WEIGHT_RE = /^([\d.]+)\s*(kg|kilograms?|g|grams?|lb|lbs|pounds?|oz|ounces?)?$/i;
/** "0.5 kg", "0.5kg" and "0.5 KG" are the same weight. */
const weightKey = (w: unknown) => String(w ?? '').toLowerCase().replace(/\s+/g, '');
const HTTPS = /^https?:\/\/\S+$/i;

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join('\u0000') === [...b].sort().join('\u0000');
/** Option values in a fixed order, to compare a row's variant with an existing one. */
const optionKey = (opts: { name: string; value: string }[]) =>
  [...opts].map((o) => `${o.name.trim().toLowerCase()}=${o.value.trim().toLowerCase()}`).sort().join('|');

export async function importProductsCsv(
  deps: ProductImportDeps,
  sellerId: string,
  storeId: string,
  text: string,
  opts: { dryRun?: boolean; canEditCost?: boolean } = {},
) {
  const dryRun = !!opts.dryRun;
  const canEditCost = opts.canEditCost !== false;
  // In a dry-run (preview) nothing is written: the mutating deps become no-ops that
  // return synthetic ids, so the same handler logic produces accurate
  // created/updated/skipped/failed counts without touching the database.
  let synthetic = 0;
  const nextId = () => `preview-${++synthetic}`;
  const d: ProductImportDeps = dryRun
    ? {
        ...deps,
        addPhysicalProduct: async () => ({ data: { product: { _id: nextId() } } }),
        editProduct: async () => ({}),
        updateVariant: async () => ({}),
        addVariant: async () => ({ data: { variant: { _id: nextId() } } }),
      }
    : deps;
  const { storeModel, categoryModel, productModel, productVariantModel } = deps.repos;
  const store = await verifyStoreOwnershipOrForbidden(storeModel, storeId, sellerId);

  const storeCategories: any[] = await categoryModel.find({ storeId, isDelete: false, status: 'active' }).lean();
  const categoryIdByName = new Map<string, string>();
  const subCategoryByParent = new Map<string, Map<string, string>>(); // parent id -> (child name -> child id)
  const parentOfCategory = new Map<string, string>(); // child id -> parent id
  for (const c of storeCategories) {
    const name = String(c.name).trim().toLowerCase();
    if (c.parentId) {
      const m = subCategoryByParent.get(String(c.parentId)) ?? new Map<string, string>();
      m.set(name, String(c._id));
      subCategoryByParent.set(String(c.parentId), m);
      parentOfCategory.set(String(c._id), String(c.parentId));
    } else categoryIdByName.set(name, String(c._id));
  }
  // A name that only exists as a subcategory still works as a Product Category (it files the product under its parent).
  for (const c of storeCategories) {
    const name = String(c.name).trim().toLowerCase();
    if (c.parentId && !categoryIdByName.has(name)) categoryIdByName.set(name, String(c._id));
  }

  // Collections (manual only), suppliers and shipping profiles of THIS store, matched by name like the form's dropdowns.
  const { collectionModel, supplierModel, shippingProfileModel } = deps.repos;
  const collectionIdByName = new Map<string, string>();
  const autoCollectionNames = new Set<string>();
  /** Manual collection id -> ids of the products already in it, so a file that repeats what is saved changes nothing. */
  const collectionMembers = new Map<string, Set<string>>();
  if (collectionModel) {
    const cols: any[] = await collectionModel.find({ storeId, isDelete: false }).select('_id title name type productIds').lean();
    for (const c of cols) {
      const n = String(c.title ?? c.name ?? '').trim().toLowerCase();
      if (!n) continue;
      if (c.type === 'manual') { collectionIdByName.set(n, String(c._id)); collectionMembers.set(String(c._id), new Set((c.productIds ?? []).map(String))); } else autoCollectionNames.add(n);
    }
  }
  const supplierIdByName = new Map<string, string>();
  if (supplierModel) {
    const rows: any[] = await supplierModel.find({ storeId, isDelete: false }).select('_id name').lean();
    for (const x of rows) supplierIdByName.set(String(x.name).trim().toLowerCase(), String(x._id));
  }
  const shippingProfileIdByName = new Map<string, string>();
  if (shippingProfileModel) {
    const rows: any[] = await shippingProfileModel.find({ storeId, isDelete: false }).select('_id name').lean();
    for (const x of rows) shippingProfileIdByName.set(String(x.name).trim().toLowerCase(), String(x._id));
  }

  // This store's products (by id and URL handle) and their variants (by SKU).
  const products: any[] = await productModel.find({ storeId, isDelete: false }).select('_id type slug name').lean();
  const productIdByName = new Map<string, string>();
  const nameById = new Map<string, string>();
  for (const p of products) {
    const n = String(p.name ?? '').trim();
    nameById.set(String(p._id), n.toLowerCase());
    if (n && !productIdByName.has(n.toLowerCase())) productIdByName.set(n.toLowerCase(), String(p._id));
  }
  const productIds = products.map((p) => String(p._id));
  const typeById = new Map<string, string>(products.map((p) => [String(p._id), p.type]));
  const productIdBySlug = new Map<string, string>();
  for (const p of products) if (p.slug) productIdBySlug.set(String(p.slug).toLowerCase(), String(p._id));
  const variantBySku = new Map<string, { id: string; productId: string }>();
  if (productIds.length) {
    const variants: any[] = await productVariantModel
      .find({ productId: { $in: productIds }, isDelete: false })
      .select('_id productId sku')
      .lean();
    for (const v of variants) {
      if (v.sku) variantBySku.set(String(v.sku).toLowerCase(), { id: String(v._id), productId: String(v.productId) });
    }
  }
  /** Handle → product created or matched earlier in THIS file, so a handle's later rows join it. */
  const productIdByHandle = new Map<string, string>();
  /** Handles whose product details have been applied in this file (later rows of a handle only add variants). */
  const handlesSeen = new Set<string>();

  // ── Specs (Spec N Name / Value): names match the store's shared product fields; an unknown name creates one.
  const { metafieldDefinitionModel: defModel, metafieldValueModel: valModel } = deps.repos;
  type SpecDef = { key: string; namespace: string; type: string; name: string };
  const specDefByName = new Map<string, SpecDef>();
  const usedSpecKeys = new Set<string>();
  if (defModel) {
    const defs: any[] = await defModel.find({ storeId, ownerResource: 'product' }).lean();
    for (const d of defs) {
      specDefByName.set(String(d.name).trim().toLowerCase(), { key: d.key, namespace: d.namespace, type: d.type, name: d.name });
      usedSpecKeys.add(String(d.key));
    }
  }
  const specKeyFor = (name: string) => {
    let base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 34);
    if (!/^[a-z]/.test(base)) base = `spec-${base}`.replace(/-$/, '');
    let key = base, n = 2;
    while (usedSpecKeys.has(key)) key = `${base.slice(0, 34)}-${n++}`;
    return key;
  };
  /** Checks the Spec cells BEFORE anything is saved, so a bad row never half-creates a product. */
  const readSpecs = (r: Record<string, string>): { name: string; value: string }[] => {
    const out: { name: string; value: string }[] = [];
    for (let n = 1; n <= PRODUCT_SPEC_PAIRS; n++) {
      const name = (r[`Spec ${n} Name`] ?? '').trim();
      const value = (r[`Spec ${n} Value`] ?? '').trim();
      if (!name && !value) continue;
      if (!name || !value) throw new BulkRowError(`Spec ${n}: give both a Name and a Value (or leave both blank)`);
      if (name.length > 60) throw new BulkRowError(`Spec ${n} Name is too long (max 60 characters)`);
      if (value.length > 500) throw new BulkRowError(`Spec ${n} Value is too long (max 500 characters)`);
      if (out.some((o) => o.name.toLowerCase() === name.toLowerCase())) throw new BulkRowError(`Spec "${name}" appears twice in this row`);
      const def = specDefByName.get(name.toLowerCase());
      if (def) { try { assertValueMatchesType(def.type as any, value, def.name); } catch (e: any) { throw new BulkRowError(e?.message ?? `Spec "${name}": invalid value`); } }
      out.push({ name, value });
    }
    return out;
  };
  /** Guesses a metafield type from a spec's value so a new shared field is typed
   *  (number / boolean / date / url) instead of always plain text. */
  const detectSpecType = (value: string): 'single_line_text_field' | 'number_integer' | 'number_decimal' | 'boolean' | 'date' | 'url' => {
    const v = value.trim();
    if (/^(true|false)$/i.test(v)) return 'boolean';
    if (/^-?\d+$/.test(v)) return 'number_integer';
    if (/^-?\d+\.\d+$/.test(v)) return 'number_decimal';
    if (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v))) return 'date';
    if (/^https?:\/\/\S+$/i.test(v)) return 'url';
    return 'single_line_text_field';
  };
  /** Only the specs whose saved value differs, so a file that repeats what is saved changes nothing. */
  const changedSpecs = async (productId: string, specs: { name: string; value: string }[]) => {
    if (!specs.length || !valModel || typeof valModel.find !== 'function' || String(productId).startsWith('preview-')) return specs;
    const saved: any[] = await valModel.find({ storeId, ownerResource: 'product', ownerId: productId }).lean();
    const current = new Map(saved.map((v) => [`${v.namespace}:${v.key}`, String(v.value ?? '')]));
    return specs.filter((s) => {
      const def = specDefByName.get(s.name.toLowerCase());
      return !def || current.get(`${def.namespace}:${def.key}`) !== s.value;
    });
  };
  const applySpecs = async (productId: string, specs: { name: string; value: string }[]) => {
    if (dryRun) return;
    if (!defModel || !valModel) return;
    for (const s of specs) {
      let def = specDefByName.get(s.name.toLowerCase());
      if (!def) {
        const key = specKeyFor(s.name);
        const type = detectSpecType(s.value);
        await defModel.create({ storeId, ownerResource: 'product', namespace: 'custom', key, name: s.name, type, required: false, storefrontAccess: true });
        def = { key, namespace: 'custom', type, name: s.name };
        specDefByName.set(s.name.toLowerCase(), def);
        usedSpecKeys.add(key);
      }
      await valModel.findOneAndUpdate(
        { storeId, ownerResource: 'product', ownerId: productId, namespace: def.namespace, key: def.key },
        { $set: { value: s.value } },
        { upsert: true },
      );
    }
  };

  /** Every cell of a row, checked. Throws BulkRowError (that row only) on anything invalid. */
  const parseRow = (r: Record<string, string>) => {
    const handle = (r['Handle'] ?? '').trim().toLowerCase();
    const sku = (r['Variant SKU'] ?? '').trim();
    const title = (r['Title'] ?? '').trim();

    const price = parseNumberCell(r['Variant Price'] ?? '', 'Variant Price', { min: 0 });
    const compareAt = parseNumberCell(r['Variant Compare At Price'] ?? '', 'Variant Compare At Price', { min: 0 });
    const stock = parseNumberCell(r['Variant Inventory Qty'] ?? '', 'Variant Inventory Qty', { min: 0, integer: true });
    const policyCell = (r['Variant Inventory Policy'] ?? '').trim().toLowerCase();
    const policy = parseEnumCell(policyCell === 'yes' ? 'continue' : policyCell === 'no' ? 'deny' : policyCell, 'Sell when out of stock', INVENTORY_POLICIES);
    const quantity = (column: string) => parseNumberCell(r[column] ?? '', column, { min: 1, max: 9999, integer: true });
    const minQty = quantity('Minimum Quantity');
    const maxQty = quantity('Maximum Quantity');
    const stepQty = quantity('Quantity Step');
    if (minQty !== undefined && maxQty !== undefined && maxQty < minQty) throw new BulkRowError('Maximum Quantity cannot be less than Minimum Quantity');
    const preCell = (r['Pre-order Date'] ?? '').trim().toLowerCase();
    let preorder: { enabled: boolean; availableOn: string | null } | undefined;
    if (preCell) {
      if (preCell === 'no') preorder = { enabled: false, availableOn: null };
      else if (preCell === 'yes') preorder = { enabled: true, availableOn: null };
      else if (/^\d{4}-\d{2}-\d{2}/.test(preCell) && !Number.isNaN(Date.parse(preCell.slice(0, 10)))) preorder = { enabled: true, availableOn: preCell.slice(0, 10) };
      else throw new BulkRowError('Pre-order Date must be a date like 2027-03-15, or yes / no');
    }
    const complementaryNames = parseListCell(r['Complementary Products'] ?? '').map((x) => x.toLowerCase());
    if (complementaryNames.length > 10) throw new BulkRowError('Complementary Products: at most 10');
    const complementaryIds = complementaryNames.map((n) => {
      const id = productIdByName.get(n);
      if (!id) throw new BulkRowError(`Complementary product "${n}" not found — write the exact product name`);
      return id;
    });
    const length = parseNumberCell(r['Variant Length (cm)'] ?? '', 'Variant Length (cm)', { min: 0 });
    const width = parseNumberCell(r['Variant Width (cm)'] ?? '', 'Variant Width (cm)', { min: 0 });
    const height = parseNumberCell(r['Variant Height (cm)'] ?? '', 'Variant Height (cm)', { min: 0 });
    const taxable = parseBoolCell(r['Variant Taxable'] ?? '', 'Variant Taxable');
    let weight = (r['Variant Weight'] ?? '').trim();
    const weightUnit = parseEnumCell(r['Variant Weight Unit'] ?? '', 'Variant Weight Unit', WEIGHT_UNITS);
    if (weight) {
      const m = WEIGHT_RE.exec(weight);
      if (!m || !(parseFloat(m[1]) > 0)) throw new BulkRowError('Variant Weight must look like 0.5 or 0.5 kg (units: kg, g, lb, oz)');
      if (m[2] && weightUnit) throw new BulkRowError('Give the weight unit in one place: inside Variant Weight ("0.5 kg") or in Variant Weight Unit');
      if (!m[2] && weightUnit) weight = `${m[1]} ${weightUnit}`;
    } else if (weightUnit) throw new BulkRowError('Variant Weight Unit needs a Variant Weight');

    // Status wins; Published (TRUE/FALSE) is the Shopify fallback. The API stores Archived as 'inactive'.
    const statusCell = parseEnumCell(r['Status'] ?? '', 'Status', STATUSES);
    const published = statusCell ? undefined : parseBoolCell(r['Published'] ?? '', 'Published');
    const status = statusCell ? (statusCell === 'archived' ? 'inactive' : statusCell) : published === undefined ? undefined : published ? 'active' : 'draft';

    const categoryName = (r['Product Category'] ?? '').trim();
    const subCategoryName = (r['Subcategory'] ?? '').trim();
    let categoryId: string | undefined;
    let subCategoryId: string | undefined;
    if (categoryName) {
      categoryId = categoryIdByName.get(categoryName.toLowerCase());
      if (!categoryId) throw new BulkRowError(`Category "${categoryName}" not found — pick one from your Categories list or create it first`);
      // A subcategory typed in the Category column is filed the way the form does: category = parent, subcategory = child.
      const parent = parentOfCategory.get(categoryId);
      if (parent) { subCategoryId = categoryId; categoryId = parent; }
    }
    if (subCategoryName) {
      if (!categoryId) throw new BulkRowError('Subcategory needs a Product Category');
      const child = subCategoryByParent.get(categoryId)?.get(subCategoryName.toLowerCase());
      if (!child) throw new BulkRowError(`Subcategory "${subCategoryName}" is not inside category "${categoryName}"`);
      subCategoryId = child;
    }

    const collectionIds: string[] = [];
    const removeCollectionIds: string[] = [];
    for (const raw of parseListCell(r['Collections'] ?? '')) {
      // "-Name" takes the product OUT of that manual collection.
      const removing = raw.startsWith('-');
      const cn = removing ? raw.slice(1).trim() : raw;
      if (removing) {
        const rid = collectionIdByName.get(cn.toLowerCase());
        if (!rid) throw new BulkRowError(`Collection "${cn}" not found — pick one from your Collections list`);
        if (!removeCollectionIds.includes(rid)) removeCollectionIds.push(rid);
        continue;
      }
      const id = collectionIdByName.get(cn.toLowerCase());
      if (!id) throw new BulkRowError(autoCollectionNames.has(cn.toLowerCase()) ? `Collection "${cn}" is automatic — products join it by its rules` : `Collection "${cn}" not found — pick one from your Collections list`);
      if (!collectionIds.includes(id)) collectionIds.push(id);
    }
    const vendor = (r['Vendor'] ?? '').trim();
    if (vendor.length > 100) throw new BulkRowError('Vendor must be 100 characters or less');
    const supplierName = (r['Supplier'] ?? '').trim();
    let supplierId: string | undefined;
    if (supplierName) {
      supplierId = supplierIdByName.get(supplierName.toLowerCase());
      if (!supplierId) throw new BulkRowError(`Supplier "${supplierName}" not found — pick one from your Suppliers list`);
    }
    const profileName = (r['Shipping Profile'] ?? '').trim();
    let shippingProfileId: string | undefined;
    if (profileName) {
      shippingProfileId = shippingProfileIdByName.get(profileName.toLowerCase());
      if (!shippingProfileId) throw new BulkRowError(`Shipping profile "${profileName}" not found — pick one from your Shipping profiles`);
    }

    const images = parseListCell(r['Image Src'] ?? '');
    if (images.some((u) => !HTTPS.test(u))) throw new BulkRowError('Image Src must be https links (separate several with ;)');
    let variantVideo = '';
    try { variantVideo = normalizeVideoUrl((r['Variant Video'] ?? '').trim()); } catch (e: any) { throw new BulkRowError(`Variant Video: ${e?.message ?? 'invalid link'}`); }
    const variantImages = parseListCell(r['Variant Image'] ?? '');
    if (variantImages.some((u) => !HTTPS.test(u))) throw new BulkRowError('Variant Image must be https links (separate several with ;)');

    let shortDescription = '';
    try { shortDescription = normalizeShortDescription(r['Short Description'] ?? ''); } catch (e: any) { throw new BulkRowError(`Short Description: ${e?.message ?? 'invalid'}`); }
    let tabs: { title: string; content: string }[] = [];
    try { tabs = normalizeProductTabs([1, 2].map((n) => ({ title: r[`Tab ${n} Title`] ?? '', content: r[`Tab ${n} Content`] ?? '' }))); } catch (e: any) { throw new BulkRowError(`Tabs: ${e?.message ?? 'invalid'}`); }
    let videoUrl = '';
    try { videoUrl = normalizeVideoUrl((r['Video URL'] ?? '').trim()); } catch (e: any) { throw new BulkRowError(`Video URL: ${e?.message ?? 'invalid link'}`); }
    let moreVideos: string[] = [];
    try { moreVideos = normalizeMoreVideos(String(r['More Video URLs'] ?? '').split('|').map((x) => x.trim()).filter(Boolean)); } catch (e: any) { throw new BulkRowError(`More Video URLs: ${e?.message ?? 'invalid link'}`); }

    // Customs: only non-blank cells (blank = leave unchanged), checked by the parser the variant form uses.
    const customsBody: Record<string, string> = {};
    if ((r['Variant Country of Origin'] ?? '').trim()) customsBody.countryOfOrigin = r['Variant Country of Origin'];
    if ((r['Variant HS Code'] ?? '').trim()) customsBody.hsCode = r['Variant HS Code'];
    if ((r['Variant Customs Description'] ?? '').trim()) customsBody.customsDescription = r['Variant Customs Description'];
    const customs = parseCustomsInput(customsBody);
    if (customs.error) throw new BulkRowError(customs.error);

    const barcodeRaw = (r['Variant Barcode'] ?? '').trim();
    let barcode: string | undefined;
    if (barcodeRaw) {
      if (/^\d(\.\d+)?e\+?\d+$/i.test(barcodeRaw)) throw new BulkRowError(`Variant Barcode "${barcodeRaw}" looks like Excel turned a long number into scientific notation — format the column as Text and type it again`);
      try { barcode = normalizeBarcode(barcodeRaw) ?? undefined; } catch (e: any) { throw new BulkRowError(`Variant Barcode: ${e?.message ?? 'invalid'}`); }
    }
    const cost = parseNumberCell(r['Variant Cost per item'] ?? '', 'Variant Cost per item', { min: 0 });
    if (cost !== undefined && !canEditCost) throw new BulkRowError('Variant Cost per item needs the permission to edit cost — leave the cell blank or ask the store owner');
    const seoTitle = (r['SEO Title'] ?? '').trim();
    const seoDescription = (r['SEO Description'] ?? '').trim();
    if (seoTitle.length > SEO_LIMITS.title.max) throw new BulkRowError(`SEO Title must be ${SEO_LIMITS.title.max} characters or less`);
    if (seoDescription.length > SEO_LIMITS.description.max) throw new BulkRowError(`SEO Description must be ${SEO_LIMITS.description.max} characters or less`);
    const altCells = (r['Image Alt Text'] ?? '').split('|').map((x) => x.replace(/\s+/g, ' ').trim());
    if (altCells.some((a) => a) && altCells.length > images.length) throw new BulkRowError('Image Alt Text has more entries than Image Src — one description per photo, in the same order, separated by |');
    if (altCells.some((a) => a.length > IMAGE_ALT_MAX)) throw new BulkRowError(`An Image Alt Text entry must be ${IMAGE_ALT_MAX} characters or less`);
    const imageAlts = images.map((url, i) => ({ url, alt: altCells[i] ?? '' })).filter((x) => x.alt);

    const options: { name: string; value: string }[] = [];
    for (const n of [1, 2, 3, 4, 5, 6]) {
      const name = (r[`Option${n} Name`] ?? '').trim();
      const value = (r[`Option${n} Value`] ?? '').trim();
      if (!name && !value) continue;
      if (!name || !value) throw new BulkRowError(`Option ${n} needs both a Name and a Value`);
      options.push({ name, value });
    }
    if (new Set(options.map((o) => o.name.toLowerCase())).size !== options.length) throw new BulkRowError('Option names must be different');

    return {
      handle, sku, title, price, compareAt, stock, policy, length, width, height, taxable, weight, status, categoryId, subCategoryId,
      collectionIds, removeCollectionIds, vendor, supplierId, shippingProfileId,
      barcode, cost, seoTitle, seoDescription, imageAlts,
      minQty, maxQty, stepQty, preorder, complementaryNames, complementaryIds,
      images, variantImages, variantVideo, shortDescription, tabs, videoUrl, moreVideos, customs: customs.value as Record<string, unknown>, options,
      description: (r['Body (HTML)'] ?? '').trim(), tags: parseListCell(r['Tags'] ?? ''), specs: readSpecs(r),
    };
  };
  type Row = ReturnType<typeof parseRow>;

  const newVariantInput = (row: Row, isDefault: boolean) => ({
    price: row.price,
    compareAtPrice: row.compareAt ?? null,
    sku: row.sku || undefined,
    barcode: row.barcode,
    options: row.options,
    stock: row.stock ?? 0,
    allowBackorder: row.policy === 'continue',
    shippingWeight: row.weight || null,
    length: row.length ?? null,
    width: row.width ?? null,
    height: row.height ?? null,
    ...row.customs,
    taxable: row.taxable ?? true,
    images: row.variantImages.length ? row.variantImages : row.images.slice(0, 1),
    ...(row.variantVideo ? { videoUrl: row.variantVideo } : {}),
    unlimitedStock: false,
    ...(isDefault ? { isDefault: true } : {}),
  });

  /** Changes to an existing variant from non-blank cells (stock is never changed by this import). */
  const variantPatchFor = (row: Row, v: any) => {
    const patch: Record<string, unknown> = {};
    if (row.price !== undefined && row.price !== v.price) patch.price = row.price;
    if (row.compareAt !== undefined && row.compareAt !== v.compareAtPrice) patch.compareAtPrice = row.compareAt;
    if (row.length !== undefined && row.length !== v.length) patch.length = row.length;
    if (row.width !== undefined && row.width !== v.width) patch.width = row.width;
    if (row.height !== undefined && row.height !== v.height) patch.height = row.height;
    if (row.weight && weightKey(row.weight) !== weightKey(v.shippingWeight)) patch.shippingWeight = row.weight;
    if (row.policy && (row.policy === 'continue') !== !!v.allowBackorder) patch.allowBackorder = row.policy === 'continue';
    for (const [k, val] of Object.entries(row.customs)) if (val !== undefined && val !== (v[k] ?? null)) patch[k] = val;
    if (row.taxable !== undefined && row.taxable !== (v.taxable !== false)) patch.taxable = row.taxable;
    const photos = row.variantImages.length ? row.variantImages : row.images.slice(0, 1);
    if (photos.length && JSON.stringify(photos) !== JSON.stringify(v.images ?? [])) patch.images = photos;
    if (row.variantVideo && row.variantVideo !== (v.videoUrl ?? '')) patch.videoUrl = row.variantVideo;
    if (row.barcode && row.barcode !== (v.barcode ?? '')) patch.barcode = row.barcode;
    if (row.cost !== undefined && row.cost !== v.costPrice) patch.costPrice = row.cost;
    return patch;
  };

  /** Changes to an existing product from non-blank cells. */
  const productPatchFor = (row: Row, p: any) => {
    const patch: Record<string, unknown> = {};
    if (row.title && row.title !== p.name) patch.name = row.title;
    // The Excel export shows plain text, so the same words must not wipe the saved formatting.
    if (row.description && !sameDescription(row.description, p.description)) patch.description = descriptionFromCell(row.description, p.description);
    if (row.tags.length && !sameSet(row.tags, p.tags ?? [])) patch.tags = row.tags;
    if (row.status && row.status !== p.status) patch.status = row.status;
    const galleryAdds = [...new Set([...row.images, ...row.variantImages])];
    if (galleryAdds.length) {
      const current: string[] = p.images ?? [];
      const next = [...row.images, ...current.filter((x) => !row.images.includes(x)), ...row.variantImages.filter((x) => !row.images.includes(x) && !current.includes(x))];
      if (JSON.stringify(next) !== JSON.stringify(current)) patch.images = next;
    }
    if (row.categoryId && row.categoryId !== String(p.categoryId)) patch.categoryId = row.categoryId;
    if (row.subCategoryId && row.subCategoryId !== String(p.subCategoryId ?? '')) patch.subCategoryId = row.subCategoryId;
    if (row.vendor && row.vendor !== (p.vendor ?? '')) patch.vendor = row.vendor;
    if (row.supplierId && row.supplierId !== String(p.supplierId ?? '')) patch.supplierId = row.supplierId;
    if (row.shippingProfileId && row.shippingProfileId !== String(p.shippingProfileId ?? '')) patch.shippingProfileId = row.shippingProfileId;
    if (row.videoUrl && row.videoUrl !== (p.videoUrl ?? '')) patch.videoUrl = row.videoUrl;
    if (row.moreVideos.length && JSON.stringify(row.moreVideos) !== JSON.stringify(p.moreVideos ?? [])) patch.moreVideos = row.moreVideos;
    if (row.shortDescription && row.shortDescription !== (p.shortDescription ?? '')) patch.shortDescription = row.shortDescription;
    if (row.imageAlts.length) {
      const have: { url: string; alt: string }[] = p.imageAlts ?? [];
      const merged = [...have.filter((a) => !row.imageAlts.some((n) => n.url === a.url)), ...row.imageAlts];
      const key = (l: { url: string; alt: string }[]) => JSON.stringify([...l].map((a) => [a.url, a.alt]).sort());
      if (key(merged) !== key(have)) patch.imageAlts = merged;
    }
    if (row.tabs.length && JSON.stringify(row.tabs.map((t) => [t.title, t.content])) !== JSON.stringify((p.tabs ?? []).map((t: any) => [t?.title, t?.content]))) patch.tabs = row.tabs;
    if (row.minQty !== undefined && row.minQty !== (p.orderMinQuantity ?? 1)) patch.orderMinQuantity = row.minQty;
    if (row.maxQty !== undefined && row.maxQty !== (p.orderMaxQuantity ?? null)) patch.orderMaxQuantity = row.maxQty;
    if (row.stepQty !== undefined && row.stepQty !== (p.orderQuantityStep ?? 1)) patch.orderQuantityStep = row.stepQty;
    if (row.preorder) {
      const on = !!p.preorder?.enabled;
      const date = p.preorder?.availableOn ? new Date(p.preorder.availableOn).toISOString().slice(0, 10) : null;
      if (row.preorder.enabled !== on || (row.preorder.availableOn && row.preorder.availableOn !== date)) patch.preorder = row.preorder;
    }
    if (row.complementaryIds.length) {
      const saved = (p.complementaryProductIds ?? []).map((id: unknown) => nameById.get(String(id)) ?? '');
      if (!sameSet(saved, row.complementaryNames)) patch.complementaryProductIds = row.complementaryIds;
    }
    return patch;
  };

  /** Google title / description from the SEO columns (non-blank cells that differ from what is saved). */
  const seoPatchFor = (row: Row, p: any): Record<string, string> => {
    const out: Record<string, string> = {};
    if (row.seoTitle && row.seoTitle !== (p?.seo?.metaTitle ?? '')) out.metaTitle = row.seoTitle;
    if (row.seoDescription && row.seoDescription !== (p?.seo?.metaDescription ?? '')) out.metaDescription = row.seoDescription;
    return out;
  };
  const applySeo = async (productId: string, seo: Record<string, string>) => {
    if (dryRun || !Object.keys(seo).length) return;
    const set: Record<string, unknown> = { 'seo.updatedAt': new Date(), 'seo.aiGenerated': false };
    for (const [k, val] of Object.entries(seo)) set[`seo.${k}`] = val;
    await productModel.updateOne({ _id: productId, storeId, isDelete: false }, { $set: set });
    deps.afterSeoWrite?.(productId);
  };
  /** Cost per item goes through the variant update (a new variant is created first, then its cost is set). */
  const applyCost = async (productId: string, variantId: string | undefined, row: Row) => {
    if (row.cost === undefined || !variantId) return;
    await d.updateVariant(sellerId, productId, variantId, { costPrice: row.cost });
  };

  const loadProduct = async (productId: string) => {
    if (dryRun && String(productId).startsWith('preview-')) {
      // A product "created" earlier in this same preview run — no DB row exists yet.
      return { _id: productId, name: '', description: '', status: 'draft', images: [], tags: [] } as any;
    }
    if (typeById.get(productId) && typeById.get(productId) !== 'physical') {
      throw new BulkRowError('That product is not a physical product — edit it from the dashboard');
    }
    const p: any = await productModel.findOne({ _id: productId, storeId, isDelete: false }).lean();
    if (!p) throw new BulkRowError('The product could not be loaded');
    return p;
  };

  /** Adds the product to the chosen manual collections (never removes it from others — same as picking them in the form). */
  const collectionsToAdd = (productId: string, ids: string[]) => ids.filter((id) => !collectionMembers.get(id)?.has(productId));
  const collectionsToRemove = (productId: string, ids: string[]) => ids.filter((id) => collectionMembers.get(id)?.has(productId));
  /** True when the row's Collections cell would really move the product (a cell that repeats what is saved is not a change). */
  const collectionsChange = (productId: string, ids: string[], removeIds: string[]) => collectionsToAdd(productId, ids).length > 0 || collectionsToRemove(productId, removeIds).length > 0;
  const applyCollections = async (productId: string, ids: string[], removeIds: string[] = []) => {
    if (dryRun || !collectionModel) return;
    const add = collectionsToAdd(productId, ids);
    const remove = collectionsToRemove(productId, removeIds);
    if (remove.length) {
      await collectionModel.updateMany({ _id: { $in: remove }, storeId, isDelete: false, type: 'manual' }, { $pull: { productIds: productId } });
      for (const id of remove) collectionMembers.get(id)?.delete(productId);
    }
    if (!add.length) return;
    await collectionModel.updateMany({ _id: { $in: add }, storeId, isDelete: false, type: 'manual' }, { $addToSet: { productIds: productId } });
    for (const id of add) collectionMembers.get(id)?.add(productId);
  };
  /** A variant's photos must live in the product gallery too (that is how the form links them). */
  const ensureGallery = async (productId: string, urls: string[]) => {
    if (dryRun || !urls.length) return;
    const p: any = await productModel.findOne({ _id: productId, storeId, isDelete: false }).select('images').lean();
    const current: string[] = p?.images ?? [];
    const missing = urls.filter((u) => !current.includes(u));
    if (missing.length) await d.editProduct(sellerId, { productId, images: [...current, ...missing] });
  };

  /** "Field: before → after" lines for the preview (scalar fields only; lists are shown as changed). */
  const show = (x: unknown) => {
    const t = Array.isArray(x) ? `${x.length} item(s)` : x && typeof x === 'object' ? 'changed' : String(x ?? '—');
    return t.length > 40 ? t.slice(0, 37) + '…' : t === '' ? '—' : t;
  };
  const describeChanges = (pp: Record<string, any>, p: any, vp: Record<string, any>, v: any) => {
    const out: string[] = [];
    for (const [k, val] of Object.entries(pp)) if (k !== 'productId') out.push(`${k}: ${show(p?.[k])} → ${show(val)}`);
    for (const [k, val] of Object.entries(vp)) out.push(`variant ${k}: ${show(v?.[k])} → ${show(val)}`);
    return out.slice(0, 12);
  };

  const handler = async (r: Record<string, string>) => {
    const row = parseRow(r);
    // Product details apply from the first row of a handle (or every row without a handle).
    const carriesProduct = !row.handle || !handlesSeen.has(row.handle);
    const handleProductId = row.handle ? productIdByHandle.get(row.handle) ?? productIdBySlug.get(row.handle) : undefined;
    const existing = row.sku ? variantBySku.get(row.sku.toLowerCase()) : undefined;

    // 1. The SKU already exists: update that variant (and its product from non-blank cells).
    if (existing) {
      if (handleProductId && handleProductId !== existing.productId) {
        throw new BulkRowError(`SKU ${row.sku} belongs to a different product than handle "${row.handle}"`);
      }
      const p = await loadProduct(existing.productId);
      const v: any = await productVariantModel.findOne({ _id: existing.id, productId: existing.productId, isDelete: false }).lean();
      if (!v) throw new BulkRowError(`SKU ${row.sku} could not be loaded`);
      const productPatch = carriesProduct ? productPatchFor(row, p) : {};
      const seoPatch = carriesProduct ? seoPatchFor(row, p) : {};
      const variantPatch = variantPatchFor(row, v);
      if (row.options.length && optionKey(row.options) !== optionKey(v.options ?? [])) variantPatch.options = row.options;
      if (row.handle) { handlesSeen.add(row.handle); productIdByHandle.set(row.handle, existing.productId); }
      const specs = carriesProduct ? await changedSpecs(existing.productId, row.specs) : [];
      if (!Object.keys(productPatch).length && !Object.keys(variantPatch).length && !Object.keys(seoPatch).length && !specs.length && !(carriesProduct && collectionsChange(existing.productId, row.collectionIds, row.removeCollectionIds))) {
        return { outcome: 'skipped' as const, note: `No changes (SKU ${row.sku})` };
      }
      const changes = describeChanges(productPatch, p, variantPatch, v);
      if (Object.keys(productPatch).length) await d.editProduct(sellerId, { productId: existing.productId, ...productPatch });
      if (Object.keys(variantPatch).length) await d.updateVariant(sellerId, existing.productId, existing.id, variantPatch);
      await applySpecs(existing.productId, specs);
      await applySeo(existing.productId, seoPatch);
      await ensureGallery(existing.productId, row.variantImages);
      if (carriesProduct) await applyCollections(existing.productId, row.collectionIds, row.removeCollectionIds);
      return { outcome: 'updated' as const, changes };
    }

    // 2. The handle's product exists (earlier in this file, or already in the store): match or add a variant.
    if (handleProductId) {
      const p = await loadProduct(handleProductId);
      const variants: any[] = await productVariantModel.find({ productId: handleProductId, isDelete: false }).lean();
      const productPatch = carriesProduct ? productPatchFor(row, p) : {};
      const specs = carriesProduct ? await changedSpecs(handleProductId, row.specs) : [];
      const seoPatch = carriesProduct ? seoPatchFor(row, p) : {};
      handlesSeen.add(row.handle);
      productIdByHandle.set(row.handle, handleProductId);
      const match = variants.find((v) => optionKey(v.options ?? []) === optionKey(row.options));
      if (Object.keys(productPatch).length) await d.editProduct(sellerId, { productId: handleProductId, ...productPatch });
      await applySpecs(handleProductId, specs);
      await applySeo(handleProductId, seoPatch);
      const collChanged = carriesProduct && collectionsChange(handleProductId, row.collectionIds, row.removeCollectionIds);
      if (carriesProduct) await applyCollections(handleProductId, row.collectionIds, row.removeCollectionIds);
      if (match) {
        const variantPatch = variantPatchFor(row, match);
        if (!Object.keys(variantPatch).length && !Object.keys(productPatch).length && !Object.keys(seoPatch).length && !specs.length && !collChanged) {
          return { outcome: 'skipped' as const, note: `No changes (${row.handle} ${row.options.map((o) => o.value).join(' / ') || 'default variant'})` };
        }
        if (Object.keys(variantPatch).length) await d.updateVariant(sellerId, handleProductId, String(match._id), variantPatch);
        await ensureGallery(handleProductId, row.variantImages);
        return { outcome: 'updated' as const };
      }
      if (row.price === undefined) throw new BulkRowError('Variant Price is required for a new variant');
      if (!row.options.length) throw new BulkRowError(`Handle "${row.handle}" already has a variant without options — give this row Option values`);
      if (variants.length >= MAX_VARIANTS_PER_PRODUCT) throw new BulkRowError(`A product can have at most ${MAX_VARIANTS_PER_PRODUCT} variants`);
      if (!d.addVariant) throw new BulkRowError('Adding variants is not available here');
      const res = await d.addVariant(sellerId, handleProductId, newVariantInput(row, false));
      const created = res?.data?.variant ?? res?.data ?? res;
      await applyCost(handleProductId, created?._id ? String(created._id) : undefined, row);
      await ensureGallery(handleProductId, row.variantImages);
      if (created?._id && (created.sku || row.sku)) variantBySku.set(String(created.sku || row.sku).toLowerCase(), { id: String(created._id), productId: handleProductId });
      return { outcome: 'created' as const };
    }

    // 3. A new product, with this row's variant as its first.
    if (!row.title) throw new BulkRowError('Title is required');
    if (row.price === undefined) throw new BulkRowError('Variant Price is required');
    let categoryId = row.categoryId;
    if (!categoryId && !store.categoryId) {
      categoryId = storeCategories[0] ? String(storeCategories[0]._id) : undefined;
      if (!categoryId) throw new BulkRowError("No category available — create one from the store's Categories page first");
    }
    const res = await d.addPhysicalProduct(sellerId, {
      storeId,
      name: row.title,
      description: row.description || row.title, // the schema requires a description
      categoryId,
      subCategoryId: row.subCategoryId,
      vendor: row.vendor || undefined,
      orderMinQuantity: row.minQty,
      orderMaxQuantity: row.maxQty,
      orderQuantityStep: row.stepQty,
      preorder: row.preorder,
      supplierId: row.supplierId,
      shippingProfileId: row.shippingProfileId,
      images: [...new Set([...row.images, ...row.variantImages])],
      imageAlts: row.imageAlts,
      videoUrl: row.videoUrl,
      moreVideos: row.moreVideos,
      shortDescription: row.shortDescription,
      tabs: row.tabs,
      tags: row.tags,
      status: row.status ?? 'draft',
      variants: [newVariantInput(row, true)],
    });
    const product = res?.data?.product;
    const variant = res?.data?.defaultVariant ?? res?.data?.variants?.[0];
    if (product) {
      const productId = String(product._id);
      typeById.set(productId, 'physical');
      if (row.handle) { productIdByHandle.set(row.handle, productId); handlesSeen.add(row.handle); }
      if (row.sku && variant) variantBySku.set(row.sku.toLowerCase(), { id: String(variant._id), productId });
      await applySpecs(productId, row.specs);
      await applySeo(productId, seoPatchFor(row, null));
      await applyCost(productId, variant ? String(variant._id) : undefined, row);
      await applyCollections(productId, row.collectionIds, row.removeCollectionIds);
      if (row.complementaryIds.length) await d.editProduct(sellerId, { productId, complementaryProductIds: row.complementaryIds });
    }
    return { outcome: 'created' as const };
  };

  return runBulkImport({
    text: expandSpecColumns(text),
    columns: PRODUCT_IMPORT_COLUMNS,
    maxRows: PRODUCT_IMPORT_MAX_ROWS,
    label: 'product',
    // Strictly in order: a handle's first row creates the product its later rows join; slugs and the plan's
    // product limit stay race-free.
    concurrency: 1,
    fileDedupeKey: (r) => {
      const sku = (r['Variant SKU'] ?? '').trim().toLowerCase();
      if (sku) return `SKU ${sku}`;
      const handle = (r['Handle'] ?? '').trim().toLowerCase();
      if (handle) {
        const opts = [1, 2, 3, 4, 5, 6].map((n) => `${(r[`Option${n} Name`] ?? '').trim().toLowerCase()}=${(r[`Option${n} Value`] ?? '').trim().toLowerCase()}`).filter((x) => x !== '=').sort().join(', ');
        return `handle ${handle}${opts ? ` with ${opts}` : ''} (no SKU)`;
      }
      const title = (r['Title'] ?? '').trim().toLowerCase();
      return title ? `name ${title} (no SKU)` : null;
    },
    handler,
  });
}

