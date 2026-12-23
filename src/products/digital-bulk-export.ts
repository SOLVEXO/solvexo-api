/* eslint-disable prettier/prettier */
import { DIGITAL_IMPORT_COLUMNS } from './digital-bulk-import';

/**
 * Digital product export in the SAME columns the digital import reads (one row per product), so an exported file can be
 * edited and imported again. File links stay empty on purpose: files are stored privately and have no public link;
 * the import never touches the files of a product that already exists.
 */
export interface DigitalExportInput {
  products: any[];
  /** product id -> its (default) variant, for the price */
  variantByProduct: Map<string, any>;
  categoryNameById: Map<string, string>;
  /** product id -> names of the MANUAL collections that contain it */
  collectionsByProduct: Map<string, string[]>;
  /** product id -> name, to write a bundle's members by name */
  productNameById: Map<string, string>;
  timeZone: string;
}

const num = (v: unknown) => (v === null || v === undefined || v === '' ? '' : String(v));
const yesNo = (b: unknown) => (b ? 'yes' : 'no');

/** "YYYY-MM-DD HH:mm" in the store's time zone (the form the import reads back). */
export function formatLocalEventDate(d: Date | string | null | undefined, timeZone: string): string {
  if (!d) return '';
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

export function buildDigitalExport(input: DigitalExportInput): { headers: string[]; rows: string[][] } {
  const headers = DIGITAL_IMPORT_COLUMNS.map((c) => c.key);
  const rows: string[][] = [];
  for (const p of input.products) {
    if (p.type && p.type !== 'digital') continue;
    const pid = String(p._id);
    const v = input.variantByProduct.get(pid) ?? {};
    const d = p.digital ?? {};
    const altByUrl = new Map<string, string>((p.imageAlts ?? []).map((a: any) => [String(a.url), String(a.alt ?? '')]));
    const alts = (p.images ?? []).map((u: string) => altByUrl.get(u) ?? '');
    const cells: Record<string, string> = {
      Title: String(p.name ?? ''),
      Handle: String(p.slug ?? ''),
      Price: num(v.price),
      'Compare At Price': num(v.compareAtPrice),
      Description: String(p.description ?? ''),
      'Short Description': String(p.shortDescription ?? ''),
      Vendor: String(p.vendor ?? ''),
      Collections: (input.collectionsByProduct.get(pid) ?? []).join('; '),
      Category: /^[a-f0-9]{24}$/i.test(String(p.categoryId ?? '')) ? input.categoryNameById.get(String(p.categoryId)) ?? '' : String(p.categoryId ?? ''),
      Tags: (p.tags ?? []).join('; '),
      Status: p.status === 'inactive' ? 'archived' : String(p.status ?? ''),
      'Image Src': (p.images ?? []).join('; '),
      'Image Alt Text': alts.some((a: string) => a) ? alts.join(' | ') : '',
      'SEO Title': String(p.seo?.metaTitle ?? ''),
      'SEO Description': String(p.seo?.metaDescription ?? ''),
      'File URL': '',
      'Access Links': (d.accessLinks ?? []).map((l: any) => `${String(l.label ?? '').replace(/[;|]/g, ' ')}|${l.url}`).join('; '),
      'Download Limit': String(d.downloadLimit ?? 'unlimited'),
      'Link Expiry Days': num(d.linkExpiryDays),
      'Pay What You Want': yesNo(p.payWhatYouWant?.enabled),
      'Minimum Price': p.payWhatYouWant?.enabled ? num(p.payWhatYouWant?.minPrice) : '',
      'License Keys': yesNo(d.licenseKeys?.enabled),
      'Devices Per Key': d.licenseKeys?.enabled ? num(d.licenseKeys?.activationLimit) : '',
      'Copies Limit': num(d.copiesLimit),
      'Event Ticket': yesNo(d.ticket?.enabled),
      'Event Date': d.ticket?.enabled ? formatLocalEventDate(d.ticket?.startsAt, input.timeZone) : '',
      Venue: d.ticket?.enabled ? String(d.ticket?.venue ?? '') : '',
      'Delivery Message': String(d.buyerDeliveryMessage ?? ''),
      'Bundle Products': (d.bundleProductIds ?? []).map((id: string) => input.productNameById.get(String(id)) ?? '').filter(Boolean).join('; '),
      'Key Stock': yesNo(d.keyStock?.enabled),
    };
    rows.push(headers.map((h) => cells[h] ?? ''));
  }
  return { headers, rows };
}
