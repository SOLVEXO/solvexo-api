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
import { descriptionFromCell, sameDescription } from '../common/bulk-import/description-text';
import { normalizeShortDescription, IMAGE_ALT_MAX } from './product-input.util';
import { SEO_LIMITS } from '../seo/seo-limits';
import { resolveStoreTimeZone } from '../common/store-timezone.util';
import { zonedLocalToUtc } from '../bookings/utils/zoned-time.util';
import { MAX_BUNDLE_PRODUCTS, MAX_COPIES_LIMIT } from './digital-input.util';
import { assertPublicHttpsUrl, ingestPrivateFile, IngestedFile } from './remote-file-ingest.util';

export const DIGITAL_IMPORT_MAX_ROWS = 100; // each row can download files, so the cap is lower than for physical products

export const DIGITAL_IMPORT_COLUMNS: BulkColumn[] = [
  { key: 'Title', required: true, description: 'Product name (required). A product with the same name or Handle that already exists is UPDATED from the non-blank cells (price, description, tags, status, vendor, collections); files and links are never changed by an import.', example: 'Photoshop Brush Pack' },
  { key: 'Handle', description: 'Optional. Only used to recognise a product that already exists (it is skipped). The web address is made from the Title.', example: 'photoshop-brush-pack' },
  { key: 'Price', required: true, aliases: ['Variant Price'], description: 'Selling price (required). With Pay What You Want this is the suggested price.', example: '19.00' },
  { key: 'Compare At Price', description: 'Old price shown struck through (optional).', example: '29.00' },
  { key: 'Description', aliases: ['Body (HTML)'], description: 'Product description. Defaults to the name when blank.', example: '120 hand-made brushes.' },
  { key: 'Short Description', description: 'One or two lines shown under the price (max 500 characters).', example: 'Instant download.' },
  { key: 'Vendor', description: 'Brand / author name shown on the product (max 100 characters).', example: 'Studio North' },
  { key: 'Collections', description: 'Names of your manual collections; separate several with a semicolon (;). The product is added to them.', example: 'Summer Sale; New Arrivals' },
  { key: 'Category', aliases: ['Product Category'], description: "Name of one of your store's categories. Blank = your store's default category.", example: 'Design' },
  { key: 'Tags', description: 'Separate tags with a semicolon (;).', example: 'brushes; design' },
  { key: 'Status', description: 'active, draft or archived. Blank = draft.', example: 'active' },
  { key: 'Image Src', aliases: ['Image URL'], description: 'https product photo link(s); separate several with a semicolon (;).', example: 'https://example.com/cover.jpg' },
  { key: 'Image Alt Text', description: `Description of each photo for screen readers and Google, in the SAME order as Image Src, separated by | (max ${IMAGE_ALT_MAX} characters each).`, example: 'Cover of the brush pack | Brush samples' },
  { key: 'SEO Title', description: `Title shown in Google for this product (max ${SEO_LIMITS.title.max} characters). Blank = automatic.`, example: 'Photoshop Brush Pack | Studio North' },
  { key: 'SEO Description', description: `Description shown in Google (max ${SEO_LIMITS.description.max} characters).`, example: '120 hand-made brushes, instant download.' },
  { key: 'File URL', description: 'Public https link(s) to the file(s) buyers download, separated by a semicolon (;). Each file is downloaded now and stored privately (max 100 MB each; for bigger files use the product form). The link must end with a file name, e.g. .pdf, .zip, .epub, .mp3, .mp4.', example: 'https://example.com/files/brushes.zip' },
  { key: 'Access Links', description: 'Links buyers get instead of / besides files (Drive, Notion, Zoom). Separate with ;. Optional label: Label|https://link. Max 10.', example: 'Course group|https://chat.example.com/join/abc' },
  { key: 'Download Limit', description: 'unlimited, 1, 3 or 5 downloads per buyer. Blank = unlimited.', example: 'unlimited' },
  { key: 'Link Expiry Days', description: 'Download link works for this many days after purchase (1-3650). Blank = never expires.', example: '30' },
  { key: 'Pay What You Want', description: 'yes / no — the buyer chooses the amount (one unit per order).', example: 'no' },
  { key: 'Minimum Price', description: 'Lowest amount a buyer may pay (needed when Pay What You Want = yes).', example: '5' },
  { key: 'License Keys', description: 'yes / no — give each buyer a license key (needs a plan that includes license keys).', example: 'no' },
  { key: 'Devices Per Key', description: 'How many devices one license key may be used on (1-1000). Blank = 1.', example: '1' },
  { key: 'Copies Limit', description: 'Sell at most this many copies (a whole number, 1 or more). Blank = unlimited.', example: '200' },
  { key: 'Event Ticket', description: 'yes / no — every unit sold becomes a ticket with its own code (scan it at the door in Digital > Tickets).', example: 'no' },
  { key: 'Event Date', description: 'Event start, YYYY-MM-DD or YYYY-MM-DD HH:mm, in YOUR store time zone. Only used when Event Ticket = yes.', example: '2027-03-15 19:00' },
  { key: 'Venue', description: 'Where the event takes place (max 200 characters). Only used when Event Ticket = yes.', example: 'City Hall, Main Road' },
  { key: 'Delivery Message', description: 'Message the buyer sees with their purchase, e.g. how to use the files (max 2000 characters).', example: 'Unzip, then open the README first.' },
  { key: 'Bundle Products', description: 'Names of your OTHER digital products to give together with this one; separate with a semicolon (;). Max 30. They must already exist (put them on earlier rows or import them first); a product that is already a bundle cannot be inside another.', example: 'Brush Pack; Texture Pack' },
  { key: 'Key Stock', description: 'yes / no — sell game keys / voucher codes from a stock you upload (Inventory > Digital > Key stock or "Import keys").', example: 'no' },
];

export interface DigitalImportDeps {
  repos: { storeModel: any; categoryModel: any; productModel: any; productVariantModel?: any; collectionModel?: any };
  addDigitalProduct: (sellerId: string, body: any) => Promise<any>;
  editProduct?: (sellerId: string, body: any) => Promise<any>;
  updateVariant?: (sellerId: string, productId: string, variantId: string, dto: any) => Promise<any>;
  upload: { uploadPrivateFile: (file: any, folder?: string) => Promise<any> };
  /** Called after a product's SEO text was written, so caches follow. */
  afterSeoWrite?: (productId: string) => void;
  /** Throws when the store's plan does not include the feature. */
  assertFeature: (storeId: string, feature: string, label: string) => Promise<void>;
}

const STATUSES = ['active', 'draft', 'archived'] as const;
const LIMITS = ['unlimited', '1', '3', '5'] as const;
/** "YYYY-MM-DD" or "YYYY-MM-DD HH:mm" (also with a T) read as the store's local time; a missing time = start of that day. */
export function parseEventDate(raw: string, timeZone: string): Date | null {
  const v = raw.trim();
  if (!v) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/.exec(v);
  if (!m) throw new BulkRowError('Event Date must look like 2027-03-15 or 2027-03-15 19:00');
  const [, y, mo, d, hh = '00', mi = '00'] = m;
  const probe = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (probe.getUTCFullYear() !== Number(y) || probe.getUTCMonth() !== Number(mo) - 1 || probe.getUTCDate() !== Number(d) || Number(hh) > 23 || Number(mi) > 59) {
    throw new BulkRowError('Event Date is not a real date or time');
  }
  return zonedLocalToUtc(`${y}-${mo}-${d}`, `${hh}:${mi}`, timeZone);
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function importDigitalProductsCsvRows(
  deps: DigitalImportDeps,
  sellerId: string,
  storeId: string,
  text: string,
  opts: { dryRun?: boolean } = {},
) {
  const dryRun = !!opts.dryRun;
  const { storeModel, categoryModel, productModel, productVariantModel, collectionModel } = deps.repos;
  const collectionIdByName = new Map<string, string>();
  /** Collection id -> ids of the products already in it, so a file that repeats what is saved is not a change. */
  const collectionMembers = new Map<string, Set<string>>();
  const newCollectionsFor = (productId: string, ids: string[]) => ids.filter((id) => !collectionMembers.get(id)?.has(productId));
  if (collectionModel) {
    const cols: any[] = await collectionModel.find({ storeId, isDelete: false, type: 'manual' }).select('_id title name productIds').lean();
    for (const c of cols) { const n = String(c.title ?? c.name ?? '').trim().toLowerCase(); if (n) { collectionIdByName.set(n, String(c._id)); collectionMembers.set(String(c._id), new Set((c.productIds ?? []).map(String))); } }
  }
  const addToCollections = async (productId: string, ids: string[]) => {
    const add = newCollectionsFor(productId, ids);
    if (!add.length || !collectionModel) return;
    await collectionModel.updateMany({ _id: { $in: add }, storeId, isDelete: false, type: 'manual' }, { $addToSet: { productIds: productId } });
    for (const id of add) collectionMembers.get(id)?.add(productId);
  };
  const applySeo = async (productId: string, seo: Record<string, string>) => {
    if (dryRun || !Object.keys(seo).length) return;
    const set: Record<string, unknown> = { 'seo.updatedAt': new Date(), 'seo.aiGenerated': false };
    for (const [k, val] of Object.entries(seo)) set[`seo.${k}`] = val;
    await productModel.updateOne({ _id: productId, storeId, isDelete: false }, { $set: set });
    deps.afterSeoWrite?.(productId);
  };
  const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
  const store: any = await verifyStoreOwnershipOrForbidden(storeModel, storeId, sellerId);
  const timeZone = resolveStoreTimeZone(store);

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
    const copies = parseNumberCell(r['Copies Limit'] ?? '', 'Copies Limit', { integer: true, min: 1, max: MAX_COPIES_LIMIT });
    const isTicket = parseBoolCell(r['Event Ticket'] ?? '', 'Event Ticket') ?? false;
    const venue = (r['Venue'] ?? '').trim();
    if (venue.length > 200) throw new BulkRowError('Venue must be 200 characters or less');
    const startsAt = isTicket ? parseEventDate(r['Event Date'] ?? '', timeZone) : null;
    const deliveryMessage = (r['Delivery Message'] ?? '').trim();
    if (deliveryMessage.length > 2000) throw new BulkRowError('Delivery Message must be 2000 characters or less');
    const bundleNames = parseListCell(r['Bundle Products'] ?? '');
    if (bundleNames.length > MAX_BUNDLE_PRODUCTS) throw new BulkRowError(`A bundle can hold at most ${MAX_BUNDLE_PRODUCTS} products`);

    const catName = (r['Category'] ?? '').trim().toLowerCase();
    const categoryId = catName ? categoryIdByName.get(catName) : undefined;
    if (catName && !categoryId) throw new BulkRowError(`Category "${r['Category']}" not found — use one of your store's categories`);

    const handle = (r['Handle'] ?? '').trim().toLowerCase();
    const vendor = (r['Vendor'] ?? '').trim();
    if (vendor.length > 100) throw new BulkRowError('Vendor must be 100 characters or less');
    const collectionIds: string[] = [];
    for (const cn of parseListCell(r['Collections'] ?? '')) {
      const id = collectionIdByName.get(cn.toLowerCase());
      if (!id) throw new BulkRowError(`Collection "${cn}" not found — pick one of your manual collections`);
      if (!collectionIds.includes(id)) collectionIds.push(id);
    }

    const seoTitle = (r['SEO Title'] ?? '').trim();
    const seoDescription = (r['SEO Description'] ?? '').trim();
    if (seoTitle.length > SEO_LIMITS.title.max) throw new BulkRowError(`SEO Title must be ${SEO_LIMITS.title.max} characters or less`);
    if (seoDescription.length > SEO_LIMITS.description.max) throw new BulkRowError(`SEO Description must be ${SEO_LIMITS.description.max} characters or less`);
    const altImages = parseListCell(r['Image Src'] ?? '');
    const altCells = (r['Image Alt Text'] ?? '').split('|').map((x) => x.replace(/\s+/g, ' ').trim());
    if (altCells.some((a) => a) && altCells.length > altImages.length) throw new BulkRowError('Image Alt Text has more entries than Image Src — one description per photo, in the same order, separated by |');
    if (altCells.some((a) => a.length > IMAGE_ALT_MAX)) throw new BulkRowError(`An Image Alt Text entry must be ${IMAGE_ALT_MAX} characters or less`);
    const imageAlts = altImages.map((url, i) => ({ url, alt: altCells[i] ?? '' })).filter((x) => x.alt);

    const dup = await productModel.findOne({ storeId, isDelete: false, $or: [{ name: new RegExp(`^${esc(title)}$`, 'i') }, ...(handle ? [{ slug: handle }] : [])] }).select('_id description shortDescription tags status vendor images imageAlts seo').lean();
    if (dup) {
      // Existing product: update from the non-blank cells (never touches files, links, keys or licence settings).
      const patch: Record<string, unknown> = {};
      const changes: string[] = [];
      const note = (field: string, from: unknown, to: unknown) => changes.push(`${field}: ${String(from ?? '—').slice(0, 30) || '—'} → ${String(to).slice(0, 30)}`);
      const desc = (r['Description'] ?? '').trim();
      if (desc && !sameDescription(desc, dup.description)) { patch.description = descriptionFromCell(desc, dup.description); note('description', dup.description, desc); }
      const shortD = (r['Short Description'] ?? '').trim();
      if (shortD && shortD !== dup.shortDescription) { patch.shortDescription = shortD; note('short description', dup.shortDescription, shortD); }
      const tags = parseListCell(r['Tags'] ?? '');
      if (tags.length && !sameSet(tags, dup.tags ?? [])) { patch.tags = tags; note('tags', (dup.tags ?? []).join(', '), tags.join(', ')); }
      const st = status === 'archived' ? 'inactive' : status;
      if (st && st !== dup.status) { patch.status = st; note('status', dup.status, st); }
      if (vendor && vendor !== (dup.vendor ?? '')) { patch.vendor = vendor; note('vendor', dup.vendor, vendor); }
      const variant = productVariantModel ? await productVariantModel.findOne({ productId: String(dup._id), isDelete: false }).sort({ isDefault: -1 }).lean() : null;
      const variantPatch: Record<string, unknown> = {};
      if (variant && Number(variant.price) !== price) { variantPatch.price = price; note('price', variant.price, price); }
      if (variant && compareAt !== undefined && Number(variant.compareAtPrice ?? 0) !== compareAt) { variantPatch.compareAtPrice = compareAt; note('compare-at price', variant.compareAtPrice, compareAt); }
      const seoSet: Record<string, string> = {};
      if (seoTitle && seoTitle !== (dup.seo?.metaTitle ?? '')) { seoSet.metaTitle = seoTitle; note('SEO title', dup.seo?.metaTitle, seoTitle); }
      if (seoDescription && seoDescription !== (dup.seo?.metaDescription ?? '')) { seoSet.metaDescription = seoDescription; note('SEO description', dup.seo?.metaDescription, seoDescription); }
      if (imageAlts.length) {
        const have: { url: string; alt: string }[] = dup.imageAlts ?? [];
        const merged = [...have.filter((a) => !imageAlts.some((n) => n.url === a.url)), ...imageAlts];
        const key = (l: { url: string; alt: string }[]) => JSON.stringify([...l].map((a) => [a.url, a.alt]).sort());
        if (key(merged) !== key(have)) { patch.imageAlts = merged; note('image descriptions', '', 'updated'); }
      }
      const addedCollections = newCollectionsFor(String(dup._id), collectionIds);
      if (addedCollections.length) note('collections', '', `+${addedCollections.length}`);
      if (!changes.length) return { outcome: 'skipped' as const, note: `No changes ("${title}")` };
      if (!dryRun) {
        // A digital product has one default variant and no variant routes: its price goes through the product edit
        // (the variant route refuses non-physical products, so a price change used to fail on every re-import).
        const hasVariantPatch = Object.keys(variantPatch).length > 0 && !!variant;
        if ((Object.keys(patch).length || hasVariantPatch) && deps.editProduct) {
          await deps.editProduct(sellerId, { productId: String(dup._id), ...patch, ...(hasVariantPatch ? variantPatch : {}) });
        }
        await applySeo(String(dup._id), seoSet);
        await addToCollections(String(dup._id), collectionIds);
      }
      return { outcome: 'updated' as const, changes };
    }

    // Bundle members are looked up by name among this store's live digital products (the server re-checks every rule on save).
    const bundleProductIds: string[] = [];
    for (const bn of bundleNames) {
      const member: any = await productModel.findOne({ storeId, isDelete: false, type: 'digital', name: new RegExp(`^${esc(bn)}$`, 'i') }).select('_id digital.bundleProductIds').lean();
      if (!member) throw new BulkRowError(`Bundle product "${bn}" not found — it must be an existing digital product of your store`);
      if ((member.digital?.bundleProductIds ?? []).length) throw new BulkRowError(`"${bn}" is already a bundle and cannot be put inside another bundle`);
      if (!bundleProductIds.includes(String(member._id))) bundleProductIds.push(String(member._id));
    }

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

    const made = await deps.addDigitalProduct(sellerId, {
      storeId,
      vendor,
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
      imageAlts,
      payWhatYouWant: { enabled: pwyw, minPrice: minPrice ?? 0 },
      digital: {
        downloadLimit: limit,
        ...(expiry !== undefined ? { linkExpiryDays: expiry } : {}),
        files: files.map((f) => ({ url: f.url, name: f.name, size: f.size, mimeType: f.mimeType })),
        accessLinks,
        keyStock: { enabled: keyStock },
        licenseKeys: { enabled: licenses, activationLimit: devices },
        ...(copies !== undefined ? { copiesLimit: copies } : {}),
        ...(isTicket ? { ticket: { enabled: true, startsAt, venue } } : {}),
        ...(deliveryMessage ? { buyerDeliveryMessage: deliveryMessage } : {}),
        ...(bundleProductIds.length ? { bundleProductIds } : {}),
      },
    });
    const newId = made?.data?.product?._id ?? made?.data?.created?.product?._id;
    if (newId) {
      await applySeo(String(newId), { ...(seoTitle ? { metaTitle: seoTitle } : {}), ...(seoDescription ? { metaDescription: seoDescription } : {}) });
      await addToCollections(String(newId), collectionIds);
    }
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
