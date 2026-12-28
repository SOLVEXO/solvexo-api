import { normalizeSeatSections, type SeatSection } from '../tickets/seat-map.util';
import { PREVIEW_PDF_PAGE_MAX, PREVIEW_WATERMARK_MAX_LENGTH } from './constants/preview.constants';
import { isStreamableMime } from '../common/digital-stream-token.util';
import { BadRequestException } from '@nestjs/common';
const DOWNLOAD_LIMITS = ['unlimited', '1', '3', '5'];

export const MAX_DIGITAL_FILES = 50;
export const MAX_DIGITAL_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
export const MAX_LINK_EXPIRY_DAYS = 3650;

const ALLOWED_EXT = new Set([
  'pdf', 'zip', 'epub',
  'mp3', 'wav', 'mp4', 'mov',
  'ttf', 'otf', 'woff', 'woff2',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg',
  'psd', 'ai', 'fig',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'txt', 'csv',
]);
const BLOCKED_EXT = new Set(['exe', 'bat', 'sh', 'msi', 'apk', 'cmd', 'com', 'scr', 'jar', 'ps1', 'vbs', 'dmg']);

export const PRIVATE_ID = /^private\/digital-products\/[A-Za-z0-9_\-./ ()]+$/;

const clean = (v: any, max: number): string | null => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};

export const fileExt = (name: string): string => {
  const i = String(name || '').lastIndexOf('.');
  return i < 0 ? '' : name.slice(i + 1).toLowerCase();
};

/** Throws when the file name has a blocked or unlisted extension. */
export function assertAllowedDigitalFile(name: string, size: number | null): void {
  const ext = fileExt(name);
  if (BLOCKED_EXT.has(ext)) throw new BadRequestException(`File type ".${ext}" is not allowed`);
  if (!ALLOWED_EXT.has(ext)) throw new BadRequestException(`File type ".${ext || 'unknown'}" is not supported`);
  if (size !== null && size > MAX_DIGITAL_FILE_BYTES) throw new BadRequestException(`"${name}" is larger than 2 GB`);
}

export const MAX_ACCESS_LINKS = 10;

/** What a shopper may see of a product's digital config before buying: never the file manifest, access links or license settings. */
export function publicDigitalView(digital: any): any {
  if (!digital) return digital;
  const { files, preview, accessLinks, licenseKeys, keyStock, bundleProductIds: _bundle, ...safe } = digital;
  return {
    ...safe,
    soldFromKeyStock: !!keyStock?.enabled,
    limitedCopies: !!safe.copiesLimit,
    bundleCount: Array.isArray(safe.bundleProductIds) ? safe.bundleProductIds.length : 0,
    fileCount: Array.isArray(files) ? files.filter((f: any) => !f?.archived).length : 0,
    linkCount: Array.isArray(accessLinks) ? accessLinks.length : 0,
    previewAvailable: !!preview?.enabled,
  };
}

/** Seller links shown to paid buyers. https only, no credentials in the URL, no private/loopback hosts. */
export function normalizeAccessLinks(input: any, existing?: any[]): { label: string; url: string; position: number }[] {
  if (input === undefined) return Array.isArray(existing) ? existing.map((l: any) => ({ label: l.label, url: l.url, position: l.position ?? 0 })) : [];
  if (!Array.isArray(input)) throw new BadRequestException('accessLinks must be an array');
  if (input.length > MAX_ACCESS_LINKS) throw new BadRequestException(`At most ${MAX_ACCESS_LINKS} links`);
  return input.map((raw: any, pos: number) => {
    const label = clean(raw?.label, 80);
    const urlRaw = clean(raw?.url, 2000);
    if (!label) throw new BadRequestException('Each link needs a label');
    if (!urlRaw) throw new BadRequestException('Each link needs a URL');
    let u: URL;
    try { u = new URL(urlRaw); } catch { throw new BadRequestException(`"${label}": invalid URL`); }
    const host = u.hostname.toLowerCase();
    if (u.protocol !== 'https:') throw new BadRequestException(`"${label}": link must start with https://`);
    if (u.username || u.password) throw new BadRequestException(`"${label}": link must not contain a username or password`);
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':')) {
      throw new BadRequestException(`"${label}": link must point to a public website`);
    }
    return { label, url: u.toString(), position: pos };
  });
}

export const MAX_COPIES_LIMIT = 10_000_000;
export const MAX_BUNDLE_PRODUCTS = 30;

/** Digital bundle members: unique 24-hex product ids, at most MAX_BUNDLE_PRODUCTS. Not sent = unchanged. (Store/type checks happen in ProductsService.) */
export function normalizeBundleProductIds(input: any, existing?: string[], selfId?: string): string[] {
  if (input === undefined) return Array.isArray(existing) ? existing.map(String) : [];
  if (!Array.isArray(input)) throw new BadRequestException('bundleProductIds must be a list');
  const ids = [...new Set(input.map((x: any) => String(x)))];
  if (ids.length > MAX_BUNDLE_PRODUCTS) throw new BadRequestException(`A bundle can hold at most ${MAX_BUNDLE_PRODUCTS} products`);
  for (const id of ids) {
    if (!/^[a-f0-9]{24}$/i.test(id)) throw new BadRequestException('bundleProductIds holds an invalid product id');
    if (selfId && id === String(selfId)) throw new BadRequestException('A bundle cannot contain itself');
  }
  return ids;
}

/** Seller setting "Limit the number of copies": a whole number of at least 1, or null (unlimited). Not sent = unchanged. */
export function normalizeCopiesLimit(input: any, existing?: number | null): number | null {
  if (input === undefined) return existing ?? null;
  if (input === null || input === '') return null;
  const n = Number(input);
  if (!Number.isInteger(n) || n < 1 || n > MAX_COPIES_LIMIT) {
    throw new BadRequestException(`copiesLimit must be a whole number between 1 and ${MAX_COPIES_LIMIT}`);
  }
  return n;
}

/** "Sell as event ticket": on/off, optional start (a real date) and venue text. Not sent = unchanged. */
export function normalizeTicket(input: any, existing?: any): { enabled: boolean; startsAt: Date | null; venue: string; seatSections: SeatSection[] } {
  const src = input === undefined ? existing : input;
  const enabled = !!src?.enabled;
  let startsAt: Date | null = null;
  if (src?.startsAt !== undefined && src?.startsAt !== null && src?.startsAt !== '') {
    const d = new Date(src.startsAt);
    if (Number.isNaN(d.getTime())) throw new BadRequestException('ticket.startsAt must be a valid date');
    startsAt = d;
  }
  const venue = String(src?.venue ?? '').trim().slice(0, 200);
  const seatSections = enabled ? normalizeSeatSections(src?.seatSections, existing?.seatSections) : [];
  return { enabled, startsAt, venue, seatSections };
}

function normalizeLicenseKeys(input: any, existing?: any) {
  const src = input === undefined ? existing : input;
  const enabled = !!src?.enabled;
  const n = Number(src?.activationLimit ?? 1);
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw new BadRequestException('activationLimit must be a whole number between 1 and 1000');
  return { enabled, activationLimit: n };
}

/**
 * Allow-lists the seller-supplied `digital` payload. Server-managed fields
 * (preview.previewSource*) are never read from input.
 *
 * File array indexes are referenced by orders, so they are never reordered:
 * existing files (matched by url) keep their index, files missing from the
 * input are archived (hidden, index kept), new files are appended, and the
 * seller's order is stored in `position`.
 */
export function normalizeDigital(input: any, existing?: any): any {
  if (!input || typeof input !== 'object') throw new BadRequestException('digital must be an object');

  const limit = input.downloadLimit === undefined ? existing?.downloadLimit ?? 'unlimited' : String(input.downloadLimit);
  if (!DOWNLOAD_LIMITS.includes(limit)) {
    throw new BadRequestException(`downloadLimit must be one of: ${DOWNLOAD_LIMITS.join(', ')}`);
  }

  let linkExpiryDays: number | null = existing?.linkExpiryDays ?? null;
  if (input.linkExpiryDays !== undefined) {
    if (input.linkExpiryDays === null) linkExpiryDays = null;
    else {
      const n = Number(input.linkExpiryDays);
      if (!Number.isInteger(n) || n < 1 || n > MAX_LINK_EXPIRY_DAYS) {
        throw new BadRequestException(`linkExpiryDays must be a whole number between 1 and ${MAX_LINK_EXPIRY_DAYS}`);
      }
      linkExpiryDays = n;
    }
  }

  const rawFiles = input.files === undefined ? null : input.files;
  if (rawFiles !== null && !Array.isArray(rawFiles)) throw new BadRequestException('files must be an array');
  if (rawFiles && rawFiles.length > MAX_DIGITAL_FILES) throw new BadRequestException(`At most ${MAX_DIGITAL_FILES} files`);

  const old: any[] = Array.isArray(existing?.files) ? existing.files.map((f: any) => (f?.toObject ? f.toObject() : f)) : [];
  let files: any[];
  if (rawFiles === null) {
    files = old;
  } else {
    files = old.map((f) => ({ ...f, archived: true }));
    rawFiles.forEach((raw: any, pos: number) => {
      if (!raw || typeof raw !== 'object') throw new BadRequestException('Invalid file entry');
      const url = clean(raw.url, 2000);
      const name = clean(raw.name, 255);
      // The upload endpoint returns a Cloudinary publicId under private/digital-products/. Only those (or a value this
      // product already holds, for legacy data) are accepted: never an arbitrary link, never another folder (e.g. KYC documents).
      const known = old.some((f) => f.url === url);
      if (!url || (!known && (!PRIVATE_ID.test(url) || url.includes('..')))) throw new BadRequestException('Each file must be uploaded through the file uploader');
      if (!name) throw new BadRequestException('Each file needs a name');
      const size = raw.size === undefined || raw.size === null ? null : Number(raw.size);
      if (size !== null && (!Number.isFinite(size) || size < 0)) throw new BadRequestException('Invalid file size');
      assertAllowedDigitalFile(name, size);

      if (raw.streamOnly && !isStreamableMime(raw.mimeType ?? files.find((f) => f.url === url)?.mimeType)) {
        throw new BadRequestException('Only video and audio files can be stream-only');
      }
      const prev = files.findIndex((f) => f.url === url);
      // url, name, size, mimeType stay what was uploaded; only descriptive fields are editable
      const entry = {
        url,
        name,
        size,
        mimeType: clean(raw.mimeType, 100),
        label: clean(raw.label, 100),
        version: clean(raw.version, 30),
        stampPdf: !!raw.stampPdf,
        streamOnly: !!raw.streamOnly,
        requiresPlan: clean(raw.requiresPlan, 40),
        position: pos,
        archived: false,
      };
      if (prev >= 0) files[prev] = { ...files[prev], ...entry };
      else files.push(entry);
    });
  }
  const accessLinks = normalizeAccessLinks(input.accessLinks, existing?.accessLinks);
  // A product needs something to deliver: a file, an access link, or (key stock) the keys themselves.
  const soldFromKeyStock = input.keyStock === undefined ? !!existing?.keyStock?.enabled : !!input.keyStock?.enabled;
  const isGiftCard = input.giftCard === undefined ? !!existing?.giftCard?.enabled : !!input.giftCard?.enabled;
  if ((rawFiles !== null || input.accessLinks !== undefined) && !isGiftCard && !soldFromKeyStock && !files.some((f) => !f.archived) && !accessLinks.length) throw new BadRequestException('At least one file or access link is required');

  // Preview: only the flag + source index come from the client
  const prev = input.preview ?? existing?.preview ?? {};
  let idx = prev.sourceFileIndex === undefined || prev.sourceFileIndex === null ? null : Number(prev.sourceFileIndex);
  if (idx !== null && (!Number.isInteger(idx) || idx < 0 || idx >= files.length)) {
    throw new BadRequestException('preview.sourceFileIndex does not match any file');
  }
  // The chosen file was removed since: the server picks another one (see ProductsService.prepareDigitalPreview).
  if (idx !== null && files[idx].archived) idx = null;
  // The seller picks the file by its storage id: the row order in the form is not the stored index.
  if (typeof prev.sourceFileUrl === 'string') {
    const found = files.findIndex((f) => !f.archived && f.url === prev.sourceFileUrl);
    idx = found >= 0 ? found : null;
  }
  const pages = prev.pageCount === undefined || prev.pageCount === null || prev.pageCount === '' ? null : Number(prev.pageCount);
  if (pages !== null && (!Number.isInteger(pages) || pages < 1 || pages > PREVIEW_PDF_PAGE_MAX)) {
    throw new BadRequestException(`Preview pages must be a whole number from 1 to ${PREVIEW_PDF_PAGE_MAX}`);
  }
  const watermark = clean(prev.watermarkText, PREVIEW_WATERMARK_MAX_LENGTH);

  return {
    files,
    accessLinks,
    giftCard: { enabled: isGiftCard },
    keyStock: { enabled: input.keyStock === undefined ? !!existing?.keyStock?.enabled : !!input.keyStock?.enabled },
    downloadLimit: limit,
    linkExpiryDays,
    copiesLimit: normalizeCopiesLimit(input.copiesLimit, existing?.copiesLimit),
    bundleProductIds: normalizeBundleProductIds(input.bundleProductIds, existing?.bundleProductIds),
    pdfStampingEnabled: input.pdfStampingEnabled === undefined ? !!existing?.pdfStampingEnabled : !!input.pdfStampingEnabled,
    multiLicense: input.multiLicense === undefined ? !!existing?.multiLicense : !!input.multiLicense,
    licenseType: input.licenseType ?? existing?.licenseType ?? undefined,
    buyerDeliveryMessage: input.buyerDeliveryMessage === undefined ? existing?.buyerDeliveryMessage ?? null : clean(input.buyerDeliveryMessage, 2000),
    preview: { enabled: !!prev.enabled, sourceFileIndex: idx, ...(pages ? { pageCount: pages } : {}), ...(watermark ? { watermarkText: watermark } : {}) },
    licenseKeys: normalizeLicenseKeys(input.licenseKeys, existing?.licenseKeys),
    ticket: normalizeTicket(input.ticket, existing?.ticket),
  };
}
