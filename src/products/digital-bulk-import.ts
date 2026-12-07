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
import { normalizeShortDescription } from './product-input.util';
import { assertPublicHttpsUrl, ingestPrivateFile, IngestedFile } from './remote-file-ingest.util';

export const DIGITAL_IMPORT_MAX_ROWS = 100; // each row can download files, so the cap is lower than for physical products

export const DIGITAL_IMPORT_COLUMNS: BulkColumn[] = [
  { key: 'Title', required: true, description: 'Product name (required). A product with the same name or Handle that already exists is skipped.', example: 'Photoshop Brush Pack' },
  { key: 'Handle', description: 'Optional. Only used to recognise a product that already exists (it is skipped). The web address is made from the Title.', example: 'photoshop-brush-pack' },
  { key: 'Price', required: true, aliases: ['Variant Price'], description: 'Selling price (required). With Pay What You Want this is the suggested price.', example: '19.00' },
  { key: 'Compare At Price', description: 'Old price shown struck through (optional).', example: '29.00' },
  { key: 'Description', aliases: ['Body (HTML)'], description: 'Product description. Defaults to the name when blank.', example: '120 hand-made brushes.' },
  { key: 'Short Description', description: 'One or two lines shown under the price (max 500 characters).', example: 'Instant download.' },
  { key: 'Category', description: "Name of one of your store's categories. Blank = your store's default category.", example: 'Design' },
  { key: 'Tags', description: 'Separate tags with a semicolon (;).', example: 'brushes; design' },
  { key: 'Status', description: 'active, draft or archived. Blank = draft.', example: 'active' },
  { key: 'Image Src', aliases: ['Image URL'], description: 'https product photo link(s); separate several with a semicolon (;).', example: 'https://example.com/cover.jpg' },
  { key: 'File URL', description: 'Public https link(s) to the file(s) buyers download, separated by a semicolon (;). Each file is downloaded now and stored privately (max 100 MB each; for bigger files use the product form). The link must end with a file name, e.g. .pdf, .zip, .epub, .mp3, .mp4.', example: 'https://example.com/files/brushes.zip' },
  { key: 'Access Links', description: 'Links buyers get instead of / besides files (Drive, Notion, Zoom). Separate with ;. Optional label: Label|https://link. Max 10.', example: 'Course group|https://chat.example.com/join/abc' },
  { key: 'Download Limit', description: 'unlimited, 1, 3 or 5 downloads per buyer. Blank = unlimited.', example: 'unlimited' },
  { key: 'Link Expiry Days', description: 'Download link works for this many days after purchase (1-3650). Blank = never expires.', example: '30' },
  { key: 'Pay What You Want', description: 'yes / no — the buyer chooses the amount (one unit per order).', example: 'no' },
  { key: 'Minimum Price', description: 'Lowest amount a buyer may pay (needed when Pay What You Want = yes).', example: '5' },
  { key: 'License Keys', description: 'yes / no — give each buyer a license key (needs a plan that includes license keys).', example: 'no' },
  { key: 'Devices Per Key', description: 'How many devices one license key may be used on (1-1000). Blank = 1.', example: '1' },
  { key: 'Key Stock', description: 'yes / no — sell game keys / voucher codes from a stock you upload (Inventory > Digital > Key stock or "Import keys").', example: 'no' },
];

export interface DigitalImportDeps {
  repos: { storeModel: any; categoryModel: any; productModel: any };
  addDigitalProduct: (sellerId: string, body: any) => Promise<any>;
  upload: { uploadPrivateFile: (file: any, folder?: string) => Promise<any> };
  /** Throws when the store's plan does not include the feature. */
  assertFeature: (storeId: string, feature: string, label: string) => Promise<void>;
}

const STATUSES = ['active', 'draft', 'archived'] as const;
const LIMITS = ['unlimited', '1', '3', '5'] as const;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function importDigitalProductsCsvRows(
  deps: DigitalImportDeps,
  sellerId: string,
  storeId: string,
  text: string,
  opts: { dryRun?: boolean } = {},
) {
  const dryRun = !!opts.dryRun;
  const { storeModel, categoryModel, productModel } = deps.repos;
  await verifyStoreOwnershipOrForbidden(storeModel, storeId, sellerId);

  const cats: any[] = await categoryModel.find({ storeId, isDelete: false, status: 'active' }).select('_id name').lean();
  const categoryIdByName = new Map<string, string>(cats.map((c) => [String(c.name).trim().toLowerCase(), String(c._id)]));

  const handler = async (r: Record<string, string>) => {
    const title = (r['Title'] ?? '').trim();
    if (!title) throw new BulkRowError('Title is required');
    const price = parseNumberCell(r['Price'] ?? '', 'Price', { required: true, min: 0 }) as number;
    const compareAt = parseNumberCell(r['Compare At Price'] ?? '', 'Compare At Price', { min: 0 });
    const status = parseEnumCell(r['Status'] ?? '', 'Status', STATUSES);
    const limit = parseEnumCell(r['Download Limit'] ?? '', 'Download Limit', LIMITS) ?? 'unlimited';
    const expiry = parseNumberCell(r['Link Expiry Days'] ?? '', 'Link Expiry Days', { integer: true, min: 1, max: 3650 });
    const pwyw = parseBoolCell(r['Pay What You Want'] ?? '', 'Pay What You Want') ?? false;
    const minPrice = parseNumberCell(r['Minimum Price'] ?? '', 'Minimum Price', { min: 0 });
    if (pwyw && (minPrice === undefined || minPrice < 1)) throw new BulkRowError('Minimum Price (at least 1) is required when Pay What You Want is yes');
    const licenses = parseBoolCell(r['License Keys'] ?? '', 'License Keys') ?? false;
    const devices = parseNumberCell(r['Devices Per Key'] ?? '', 'Devices Per Key', { integer: true, min: 1, max: 1000 }) ?? 1;
    const keyStock = parseBoolCell(r['Key Stock'] ?? '', 'Key Stock') ?? false;
    if (licenses) await deps.assertFeature(storeId, 'digitalLicensesAllowed', 'License keys');
    if (keyStock && licenses) throw new BulkRowError('Use either License Keys or Key Stock, not both');

    const catName = (r['Category'] ?? '').trim().toLowerCase();
    const categoryId = catName ? categoryIdByName.get(catName) : undefined;
    if (catName && !categoryId) throw new BulkRowError(`Category "${r['Category']}" not found — use one of your store's categories`);

    const handle = (r['Handle'] ?? '').trim().toLowerCase();
    const dup = await productModel.findOne({ storeId, isDelete: false, $or: [{ name: new RegExp(`^${esc(title)}$`, 'i') }, ...(handle ? [{ slug: handle }] : [])] }).select('_id').lean();
    if (dup) return { outcome: 'skipped' as const, note: `"${title}" already exists` };

    const images = parseListCell(r['Image Src'] ?? '');
    const fileUrls = parseListCell(r['File URL'] ?? '');
    const linkCells = parseListCell(r['Access Links'] ?? '');
    if (!fileUrls.length && !linkCells.length && !keyStock) throw new BulkRowError('Add at least one File URL or Access Link (or turn on Key Stock)');
    if (fileUrls.length > 10) throw new BulkRowError('At most 10 files per row in an import');

    const accessLinks = linkCells.map((c, i) => {
      const bar = c.indexOf('|');
      const label = bar > 0 ? c.slice(0, bar).trim() : `Link ${i + 1}`;
      return { label, url: (bar > 0 ? c.slice(bar + 1) : c).trim() };
    });

    // Preview: only check that the links are safe, never download or write anything.
    const files: IngestedFile[] = [];
    for (const u of fileUrls) {
      try {
        if (dryRun) await assertPublicHttpsUrl(u);
        else files.push(await ingestPrivateFile(deps.upload, u));
      } catch (e: any) {
        throw new BulkRowError(`File "${u.length > 60 ? u.slice(0, 57) + '…' : u}": ${e?.response?.message ?? e?.message ?? 'could not be used'}`);
      }
    }
    if (dryRun) return { outcome: 'created' as const, ...(fileUrls.length ? { note: `${fileUrls.length} file(s) will be downloaded on import` } : {}) };

    await deps.addDigitalProduct(sellerId, {
      storeId,
      productType: 'digital',
      name: title,
      description: (r['Description'] ?? '').trim() || title,
      shortDescription: normalizeShortDescription((r['Short Description'] ?? '').trim() || undefined),
      price,
      compareAtPrice: compareAt,
      categoryId,
      tags: parseListCell(r['Tags'] ?? ''),
      status: status === 'archived' ? 'inactive' : status ?? 'draft',
      images,
      payWhatYouWant: { enabled: pwyw, minPrice: minPrice ?? 0 },
      digital: {
        downloadLimit: limit,
        ...(expiry !== undefined ? { linkExpiryDays: expiry } : {}),
        files: files.map((f) => ({ url: f.url, name: f.name, size: f.size, mimeType: f.mimeType })),
        accessLinks,
        keyStock: { enabled: keyStock },
        licenseKeys: { enabled: licenses, activationLimit: devices },
      },
    });
    return { outcome: 'created' as const };
  };

  return runBulkImport({
    text,
    columns: DIGITAL_IMPORT_COLUMNS,
    maxRows: DIGITAL_IMPORT_MAX_ROWS,
    label: 'digital product',
    concurrency: 1,
    fileDedupeKey: (r) => ((r['Handle'] ?? '').trim() || (r['Title'] ?? '').trim()).toLowerCase() || null,
    handler,
  });
}
