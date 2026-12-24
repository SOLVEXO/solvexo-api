/* eslint-disable prettier/prettier */
import { resolvePriceDifferenceSettings } from './pos-price-difference.util';
import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { UploadService } from '@/upload/upload.service';
import { detectImageMime } from './pos-product-edit.service';
import { DatabaseService } from '@/database/databaseservice';
import { PosService } from './pos.service';
import { PosAuthorizer } from './pos-authorizer.service';
import { fiscalProviderFor, NotConfiguredFiscalProvider } from './connectors/fiscal';
import { cardGatewayFor, NotConfiguredCardGateway } from './connectors/card-gateway';
import { isoExponent } from '@/common/money-minor.util';

/** G6.1: a provider exists and is not a "not configured" placeholder (the mock counts outside production; it is never built in production). */
export const providerUsable = (p: object | null): boolean => !!p && !(p instanceof NotConfiguredFiscalProvider) && !(p instanceof NotConfiguredCardGateway);

type Req = any;
interface Tokens { employee?: string; approver?: string }
/** A finite number with at most one decimal (label sizes are in mm with 0.1 mm precision). */
const isTenthMm = (v: any) => typeof v === 'number' && Number.isFinite(v) && Math.abs(Math.round(v * 10) - v * 10) < 1e-9;
const bad = (code: string, message: string, extra: object = {}) => new BadRequestException({ statusCode: 400, code, message, ...extra });

/** Receipt designer (what the printed / shared receipt shows) — defaults keep today's receipts unchanged. */
export const RECEIPT_LOGO_MAX_BYTES = 2 * 1024 * 1024;
export const RECEIPT_DEFAULTS = { showLogo: true, showStoreAddress: true, showTaxId: true, showTaxBreakdown: true, showQr: true, showCashierName: true, showCustomerName: true, showLoyaltyBalance: true, showBarcode: false, defaultPaperWidth: 80, promoText: null as string | null };
/** Which in-app alerts managers see (Home pulse / Needs attention). Delivery is in-app only for now. */
export const ALERT_DEFAULTS = { lowStock: true, expiringLots: true, largeRefund: true, cashVariance: true, attendanceAnomalies: true, unsyncedSales: true, sealFailure: true, priceDifferences: true };
/** Till security (the PIN and its lock-out rules stay as built; these are the knobs the owner turns). */
export const SECURITY_DEFAULTS = { autoLockMinutes: 5, lockOnBackground: false, requirePinForReprint: false, hideCostsFromManagers: false, blockSalesAtZeroStock: false };
/** G5.3–G5.5 — provider-dependent features (pending-decision pattern): every one OFF by default; the admin panel / owner turns them on. */
export const CONNECTOR_DEFAULTS = { emailReceipts: false, smsReceipts: false, cardExternalTerminal: false, cardGateway: false, fiscal: false, raastDisabled: false };
/** G5.3: the printed receipt QR's lifetime is at least 30 days. */
export const RECEIPT_LINK_MIN_DAYS = 30;
export function receiptLinkDays(s: { receiptLinkDays?: number | null; returnApprovalAfterDays?: number | null } | null | undefined): number {
  return s?.receiptLinkDays ?? Math.max(RECEIPT_LINK_MIN_DAYS, s?.returnApprovalAfterDays ?? 0);
}

/**
 * G4.4 — store-level settings the settings hub edits (owner only; managers read): receipt designer, in-app alerts, security, plus the sync / backup status read-out.
 * Stored in PosSettings (additive fields, defaults = today's behaviour); every change audited with before / after.
 */
@Injectable()
export class PosStoreSettingsService {
  constructor(private readonly db: DatabaseService, private readonly pos: PosService, private readonly auth: PosAuthorizer, @Optional() private readonly upload?: UploadService) {}
  private get r(): any { return this.db.repositories; }

  private async read(storeId: string) {
    await this.r.posSettingsModel.updateOne({ storeId }, { $setOnInsert: { storeId } }, { upsert: true });
    const s: any = await this.r.posSettingsModel.findOne({ storeId }).select('receiptLogoUrl receiptOptions alertPrefs securityPrefs connectorPrefs receiptLinkDays receiptLinkDaysSince returnApprovalAfterDays autoLockMinutes receiptHeader receiptFooter businessName businessAddress businessTaxId priceDifferenceSettings').lean();
    const store: any = await this.r.storeModel.findById(storeId).select('baseCurrency').lean();
    const currency = String(store?.baseCurrency || 'USD').toUpperCase();
    return {
      receipt: { ...RECEIPT_DEFAULTS, ...(s?.receiptOptions ?? {}), header: s?.receiptHeader ?? null, footer: s?.receiptFooter ?? null, logoUrl: s?.receiptLogoUrl ?? null },
      alerts: { ...ALERT_DEFAULTS, ...(s?.alertPrefs ?? {}) },
      security: { ...SECURITY_DEFAULTS, ...(s?.securityPrefs ?? {}), autoLockMinutes: s?.autoLockMinutes ?? SECURITY_DEFAULTS.autoLockMinutes },
      profile: { businessName: s?.businessName ?? null, businessAddress: s?.businessAddress ?? null, businessTaxId: s?.businessTaxId ?? null },
      connectors: { ...CONNECTOR_DEFAULTS, ...(s?.connectorPrefs ?? {}) },
      priceDifference: { ...resolvePriceDifferenceSettings(s?.priceDifferenceSettings), currency, currencyExponent: isoExponent(currency) }, // L1: owner alert threshold = max(percent of the sale, fixedMinor)
      receiptLinks: { days: receiptLinkDays(s), custom: s?.receiptLinkDays ?? null, minDays: RECEIPT_LINK_MIN_DAYS, since: s?.receiptLinkDaysSince ?? null },
    };
  }

  /**
   * Store branding for the till (name + logo), resolved exactly as the web storefront's header does:
   * name = Store.name; logo = the live header's custom logo when `logoSource === 'custom'`, otherwise Store.logo.
   * Read-only, tenant-checked, no employee token (the PIN screen shows it before anyone signs in).
   */
  async getBranding(req: Req, storeId: string) {
    await this.pos.verifyStoreOwnership(storeId, req.user.userId);
    const store: any = await this.r.storeModel.findOne({ _id: storeId }).select('name logo updatedAt').lean();
    // The PUBLISHED (live) theme only — `header` is the live copy; edits sitting in `draft` change neither the logo nor the stamp.
    const theme: any = await this.r.storeThemeModel.findOne({ storeId, status: 'active' }).select('header.logoSource header.customLogoUrl lastPublishedAt updatedAt').lean();
    const custom = theme?.header?.logoSource === 'custom' ? String(theme?.header?.customLogoUrl ?? '').trim() : '';
    const logoUrl = custom || (store?.logo ? String(store.logo).trim() : '') || null;
    // updatedAt moves when ANY input moves: the store (name / logo) or the live theme (its last publish; updatedAt for a theme never published).
    const stamps = [store?.updatedAt, theme?.lastPublishedAt ?? theme?.updatedAt].filter(Boolean).map((d: any) => new Date(d).getTime());
    return { success: true, data: { storeId, displayName: store?.name ?? '', logoUrl, updatedAt: stamps.length ? new Date(Math.max(...stamps)).toISOString() : null } };
  }

  // ── P3 label templates (per store, synced to every till) ─────────────────────────────────────────────────────────────────────────────────
  /** Cleans one template (the till's label design); throws a 400 naming the field. Pure. */
  static cleanLabelTemplate(t: any, i: number): Record<string, any> {
    const int = (v: any, lo: number, hi: number, field: string) => { if (!isTenthMm(v) || v < lo || v > hi) throw bad('LABEL_TEMPLATE_INVALID', `Template ${i + 1}: ${field} must be from ${lo} to ${hi}, in steps of 0.1.`); return v; };
    const name = typeof t?.name === 'string' ? t.name.trim().slice(0, 40) : '';
    if (!name) throw bad('LABEL_TEMPLATE_INVALID', `Template ${i + 1}: give it a name.`);
    const barcodeType = t?.barcodeType === 'code128' ? 'code128' : t?.barcodeType === 'ean13' || t?.barcodeType === undefined ? 'ean13' : null;
    if (!barcodeType) throw bad('LABEL_TEMPLATE_INVALID', `Template ${i + 1}: barcode must be EAN-13 or Code 128.`);
    const flag = (k: string, d: boolean) => (typeof t?.[k] === 'boolean' ? t[k] : d);
    return {
      id: typeof t?.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(t.id) ? t.id : `t${Date.now().toString(36)}${i}`,
      name, widthMm: int(t?.widthMm, 10, 110, 'width (mm)'), heightMm: int(t?.heightMm, 10, 300, 'height (mm)'), barcodeType,
      showStoreName: flag('showStoreName', true), showVariant: flag('showVariant', true), showPrice: flag('showPrice', true), showSku: flag('showSku', false), showExpiry: flag('showExpiry', false), showLot: flag('showLot', false),
      isDefault: t?.isDefault === true,
    };
  }

  /** Cleans one SAVED label size (a name for a width × height × gap the shop uses); throws a 400 naming the field. Pure. */
  static cleanLabelSize(x: any, i: number): Record<string, any> {
    const num = (v: any, lo: number, hi: number, field: string) => { if (!isTenthMm(v) || v < lo || v > hi) throw bad('LABEL_SIZE_INVALID', `Size ${i + 1}: ${field} must be from ${lo} to ${hi} mm, in steps of 0.1.`); return v; };
    const name = typeof x?.name === 'string' ? x.name.trim().slice(0, 40) : '';
    if (!name) throw bad('LABEL_SIZE_INVALID', `Size ${i + 1}: give it a name.`);
    return {
      id: typeof x?.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(x.id) ? x.id : `s${Date.now().toString(36)}${i}`,
      name, widthMm: num(x?.widthMm, 10, 110, 'width'), heightMm: num(x?.heightMm, 10, 300, 'height'), gapMm: num(x?.gapMm ?? 2, 0, 10, 'gap'),
    };
  }

  // ── L6: smart home grid ───────────────────────────────────────────────────────────────────────────────────
  /** One tile: a product, a category, or a till action. Anything else is dropped; text is trimmed and bounded. */
  static cleanTile(x: any, i: number): Record<string, any> {
    const type = ['product', 'category', 'action'].includes(x?.type) ? x.type : null;
    if (!type) throw bad('HOME_TILE_INVALID', `Tile ${i + 1}: type must be product, category or action.`);
    const refId = String(x?.refId ?? '').trim().slice(0, 80);
    if (!refId) throw bad('HOME_TILE_INVALID', `Tile ${i + 1}: pick what it opens.`);
    const color = /^#[0-9a-fA-F]{6}$/.test(String(x?.color ?? '')) ? String(x.color) : null;
    return { id: typeof x?.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(x.id) ? x.id : `t${Date.now().toString(36)}${i}`, type, refId, label: String(x?.label ?? '').trim().slice(0, 40) || null, color };
  }

  private cleanTiles(list: any, what: string) {
    if (!Array.isArray(list) || list.length > 60) throw bad('HOME_GRID_INVALID', `${what}: send a list of at most 60 tiles.`);
    const seen = new Set<string>();
    return list.map((x, i) => PosStoreSettingsService.cleanTile(x, i)).map((t) => { if (seen.has(t.id)) t.id = `${t.id}-${seen.size}`; seen.add(t.id); return t; });
  }

  async getHomeGrid(req: Req, storeId: string) {
    await this.pos.verifyStoreOwnership(storeId, req.user.userId);
    const s: any = await this.r.posSettingsModel.findOne({ storeId }).select('homeGrid homeGridUpdatedAt').lean();
    return { success: true, data: { tiles: s?.homeGrid?.tiles ?? [], registers: s?.homeGrid?.registers ?? {}, updatedAt: s?.homeGridUpdatedAt ? new Date(s.homeGridUpdatedAt).toISOString() : null } };
  }

  /** Replaces the store's tiles (store-wide `tiles`, and per-register `registers[registerId]`). Managers and the owner (`catalog.edit`); audited. */
  async putHomeGrid(req: Req, storeId: string, body: any, t: Tokens) {
    const a = await this.auth.authorize(req, { storeId, action: 'catalog.edit', employeeToken: t.employee });
    const tiles = this.cleanTiles(body?.tiles ?? [], 'Store tiles');
    const registers: Record<string, any[]> = {};
    const reg = body?.registers ?? {};
    if (typeof reg !== 'object' || Array.isArray(reg) || Object.keys(reg).length > 30) throw bad('HOME_GRID_INVALID', 'registers must be an object of at most 30 registers.');
    for (const [id, list] of Object.entries(reg)) { if (/^[A-Za-z0-9_-]{1,40}$/.test(id)) registers[id] = this.cleanTiles(list, `Register ${id}`); }
    const now = new Date();
    await this.r.posSettingsModel.updateOne({ storeId }, { $set: { homeGrid: { tiles, registers }, homeGridUpdatedAt: now }, $setOnInsert: { storeId } }, { upsert: true });
    await this.r.posAuditLogModel.create([{ storeId, employeeId: a.employeeId ?? null, action: 'home_grid_updated', targetId: null, targetType: 'settings', metadata: { tiles: tiles.length, registers: Object.keys(registers).length } }]);
    return { success: true, data: { tiles, registers, updatedAt: now.toISOString() } };
  }

  /** Best sellers of the last 30 days that are not pinned yet — a SUGGESTION list only; nothing is ever added to the grid automatically. */
  async homeGridSuggestions(req: Req, storeId: string, limit = 12) {
    await this.pos.verifyStoreOwnership(storeId, req.user.userId);
    const s: any = await this.r.posSettingsModel.findOne({ storeId }).select('homeGrid').lean();
    const pinned = new Set<string>([...(s?.homeGrid?.tiles ?? []), ...Object.values(s?.homeGrid?.registers ?? {}).flat()].filter((t: any) => t?.type === 'product').map((t: any) => String(t.refId)));
    const since = new Date(Date.now() - 30 * 86_400_000);
    const rows: any[] = await this.r.saleModel.aggregate([
      { $match: { storeId, createdAt: { $gte: since }, status: { $in: ['completed', 'partially_refunded'] } } },
      { $project: { items: 1 } }, { $unwind: '$items' },
      { $group: { _id: '$items.productId', name: { $first: '$items.name' }, qty: { $sum: '$items.qty' }, sales: { $sum: 1 } } },
      { $sort: { qty: -1 } }, { $limit: 60 },
    ]);
    const items = rows.filter((x) => x._id && !pinned.has(String(x._id))).slice(0, Math.min(30, Math.max(1, limit))).map((x) => ({ type: 'product', refId: String(x._id), label: x.name ?? null, qty: x.qty, sales: x.sales }));
    return { success: true, data: { items, basedOnDays: 30 } };
  }

  // ── L7: weighing-scale label rules + the report of existing barcodes that look like a scale label ───────────────
  static readonly DEFAULT_SCALE_RULES = [{ prefix: '21', mode: 'price', itemDigits: 5, valueDigits: 5, innerCheck: false, weightUnitGrams: 1, priceDecimals: 2 }, { prefix: '22', mode: 'weight', itemDigits: 5, valueDigits: 5, innerCheck: false, weightUnitGrams: 1, priceDecimals: 2 }];

  private static cleanScaleRule(x: any) {
    const int = (v: any, lo: number, hi: number, d: number) => { const n = Number(v ?? d); if (!Number.isInteger(n) || n < lo || n > hi) throw bad('SCALE_RULE_INVALID', `A scale rule has a value outside ${lo}–${hi}.`); return n; };
    if (!/^\d{2}$/.test(String(x?.prefix ?? ''))) throw bad('SCALE_RULE_INVALID', 'A scale prefix is two digits (for example 22).');
    const mode = x?.mode === 'price' ? 'price' : x?.mode === 'weight' ? 'weight' : null;
    if (!mode) throw bad('SCALE_RULE_INVALID', 'A scale rule is either price or weight.');
    const itemDigits = int(x.itemDigits, 3, 6, 5), valueDigits = int(x.valueDigits, 4, 6, 5), innerCheck = x.innerCheck === true;
    if (2 + itemDigits + (innerCheck ? 1 : 0) + valueDigits + 1 !== 13) throw bad('SCALE_RULE_INVALID', 'The digits of a rule must add up to a 13-digit EAN (prefix 2 + item + value + check digit, plus 1 for an inner check).');
    return { prefix: String(x.prefix), mode, itemDigits, valueDigits, innerCheck, weightUnitGrams: int(x.weightUnitGrams, 1, 1000, 1), priceDecimals: int(x.priceDecimals, 0, 3, 2) };
  }

  async getScale(req: Req, storeId: string) {
    await this.pos.verifyStoreOwnership(storeId, req.user.userId);
    const s: any = await this.r.posSettingsModel.findOne({ storeId }).select('scaleRules').lean();
    const rules = Array.isArray(s?.scaleRules?.rules) && s.scaleRules.rules.length ? s.scaleRules.rules : PosStoreSettingsService.DEFAULT_SCALE_RULES;
    // existing barcodes that start with a scale prefix: they would be read as a scale label, not as a product code
    const prefixes = [...new Set<string>(rules.map((x: any) => String(x.prefix)))];
    const rows: any[] = await this.r.productVariantModel.find({ storeId, isDelete: false, barcode: { $regex: `^(${prefixes.join('|')})\\d{11}$` } }).select('productId sku barcode').limit(500).lean();
    return { success: true, data: { rules, isDefault: !(s?.scaleRules?.rules?.length), collisions: rows.map((v) => ({ variantId: String(v._id), productId: String(v.productId), sku: v.sku ?? null, barcode: v.barcode })) } };
  }

  async putScale(req: Req, storeId: string, body: any, t: Tokens) {
    const a = await this.auth.authorize(req, { storeId, action: 'catalog.edit', employeeToken: t.employee });
    if (!Array.isArray(body?.rules) || body.rules.length > 6) throw bad('SCALE_RULE_INVALID', 'Send between 0 and 6 scale rules.');
    const rules = body.rules.map((x: any) => PosStoreSettingsService.cleanScaleRule(x));
    if (new Set(rules.map((x: any) => x.prefix)).size !== rules.length) throw bad('SCALE_RULE_INVALID', 'Two rules use the same prefix.');
    await this.r.posSettingsModel.updateOne({ storeId }, { $set: { scaleRules: { rules } }, $setOnInsert: { storeId } }, { upsert: true });
    await this.r.posAuditLogModel.create([{ storeId, employeeId: a.employeeId ?? null, action: 'scale_rules_updated', targetId: null, targetType: 'settings', metadata: { rules: rules.length } }]);
    return this.getScale(req, storeId);
  }

  // ── L8: restaurant mode (a per-store setting: floor plan + kitchen stations) ────────────────────────────────
  private static id(v: any, fallback: string) { return typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v) ? v : fallback; }
  private static text(v: any, max: number, what: string) { const t = String(v ?? '').trim().slice(0, max); if (!t) throw bad('RESTAURANT_INVALID', `${what} needs a name.`); return t; }

  /** Validates and normalises the restaurant setup. Duplicate ids get a suffix; a station may only list categories once across stations. */
  static cleanRestaurant(b: any) {
    const floorsIn = Array.isArray(b?.floors) ? b.floors : [];
    const stationsIn = Array.isArray(b?.stations) ? b.stations : [];
    if (floorsIn.length > 10 || stationsIn.length > 12) throw bad('RESTAURANT_INVALID', 'At most 10 floors and 12 kitchen stations.');
    const seen = new Set<string>(); const uniq = (id: string) => { let x = id, n = 1; while (seen.has(x)) x = `${id}-${n++}`; seen.add(x); return x; };
    let tableCount = 0;
    const floors = floorsIn.map((f: any, i: number) => ({
      id: uniq(PosStoreSettingsService.id(f?.id, `f${i + 1}`)), name: PosStoreSettingsService.text(f?.name, 40, `Floor ${i + 1}`),
      tables: (Array.isArray(f?.tables) ? f.tables : []).map((t: any, k: number) => {
        if (++tableCount > 200) throw bad('RESTAURANT_INVALID', 'At most 200 tables.');
        const n = (v: any, lo: number, hi: number, d: number) => { const x = Number(v); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
        return { id: uniq(PosStoreSettingsService.id(t?.id, `t${i + 1}-${k + 1}`)), name: PosStoreSettingsService.text(t?.name, 20, `Table ${k + 1}`), seats: Math.round(n(t?.seats, 1, 50, 4)), x: n(t?.x, 0, 1, 0), y: n(t?.y, 0, 1, 0) };
      }),
    }));
    const used = new Set<string>();
    const stations = stationsIn.map((s: any, i: number) => ({
      id: uniq(PosStoreSettingsService.id(s?.id, `k${i + 1}`)), name: PosStoreSettingsService.text(s?.name, 30, `Station ${i + 1}`),
      categoryIds: (Array.isArray(s?.categoryIds) ? s.categoryIds : []).map((c: any) => String(c).slice(0, 80)).filter((c: string) => { if (!c || used.has(c)) return false; used.add(c); return true; }),
      printerId: typeof s?.printerId === 'string' ? s.printerId.slice(0, 80) : null,
    }));
    return { enabled: b?.enabled === true, floors, stations, courses: (Array.isArray(b?.courses) ? b.courses : ['Starter', 'Main', 'Dessert']).map((c: any) => String(c).trim().slice(0, 20)).filter(Boolean).slice(0, 6) };
  }

  async getRestaurant(req: Req, storeId: string) {
    await this.pos.verifyStoreOwnership(storeId, req.user.userId);
    const s: any = await this.r.posSettingsModel.findOne({ storeId }).select('restaurant restaurantUpdatedAt').lean();
    return { success: true, data: { ...(s?.restaurant ?? { enabled: false, floors: [], stations: [], courses: ['Starter', 'Main', 'Dessert'] }), updatedAt: s?.restaurantUpdatedAt ? new Date(s.restaurantUpdatedAt).toISOString() : null } };
  }

  /** Owner only (it changes how the whole store sells). Audited. */
  async putRestaurant(req: Req, storeId: string, body: any, t: Tokens) {
    const a = await this.auth.authorize(req, { storeId, action: 'settings.store.edit', employeeToken: t.employee });
    const cleaned = PosStoreSettingsService.cleanRestaurant(body);
    const now = new Date();
    await this.r.posSettingsModel.updateOne({ storeId }, { $set: { restaurant: cleaned, restaurantUpdatedAt: now }, $setOnInsert: { storeId } }, { upsert: true });
    await this.r.posAuditLogModel.create([{ storeId, employeeId: a.employeeId ?? null, action: 'restaurant_setup_updated', targetId: null, targetType: 'settings', metadata: { enabled: cleaned.enabled, floors: cleaned.floors.length, stations: cleaned.stations.length } }]);
    return { success: true, data: { ...cleaned, updatedAt: now.toISOString() } };
  }

  /** A kitchen void: the till already removed the line; this records who approved it and why. A manager's approval is REQUIRED (never trusted from the till alone). */
  async kitchenVoid(req: Req, storeId: string, body: any, t: Tokens) {
    await this.pos.verifyStoreOwnership(storeId, req.user.userId);
    const at = body?.at && !isNaN(new Date(body.at).getTime()) ? new Date(body.at) : new Date();
    const approver = await this.pos.verifyEmployeeToken(t.approver, storeId, at);
    if (!approver || (approver.role !== 'manager' && approver.role !== 'owner')) throw bad('APPROVAL_REQUIRED', 'A manager must approve voiding something the kitchen already has.');
    const reasonCode = String(body?.reasonCode ?? '').trim().slice(0, 40);
    if (!reasonCode) throw bad('REASON_REQUIRED', 'Say why it is being voided.');
    const qty = Math.round(Number(body?.qty));
    if (!Number.isFinite(qty) || qty < 1 || qty > 999) throw bad('VOID_INVALID', 'Quantity must be a whole number of at least 1.');
    const clean = (v: any, n: number) => String(v ?? '').slice(0, n);
    const requester = await this.pos.verifyEmployeeToken(t.employee, storeId).catch(() => null);
    await this.r.posAuditLogModel.create([{
      storeId, employeeId: approver.employeeId ?? null, action: 'restaurant_kitchen_void', targetId: clean(body?.ticketId, 80) || null, targetType: 'restaurant_ticket',
      metadata: { item: clean(body?.item, 80), qty, reasonCode, reason: clean(body?.reason, 200), table: clean(body?.table, 40), station: clean(body?.station, 40), requestedBy: requester?.employeeId ?? null, approvedBy: approver.employeeId ?? null, at: at.toISOString() },
    }]);
    return { success: true, data: { recorded: true } };
  }

  async getLabelTemplates(req: Req, storeId: string) {
    await this.pos.verifyStoreOwnership(storeId, req.user.userId);
    const s: any = await this.r.posSettingsModel.findOne({ storeId }).select('labelTemplates labelTemplatesUpdatedAt labelSizes').lean();
    return { success: true, data: { templates: s?.labelTemplates ?? [], sizes: s?.labelSizes ?? [], updatedAt: s?.labelTemplatesUpdatedAt ? new Date(s.labelTemplatesUpdatedAt).toISOString() : null } };
  }

  /** Replaces the store's label designs (managers and the owner — the `catalog.edit` action). Audited with the before / after names. */
  async putLabelTemplates(req: Req, storeId: string, body: any, t: Tokens) {
    const a = await this.auth.authorize(req, { storeId, action: 'catalog.edit', employeeToken: t.employee });
    if (!Array.isArray(body?.templates) || body.templates.length > 20) throw bad('LABEL_TEMPLATE_INVALID', 'Send a list of at most 20 label templates.');
    const cleaned = body.templates.map((x: any, i: number) => PosStoreSettingsService.cleanLabelTemplate(x, i));
    const ids = new Set<string>();
    for (const c of cleaned) { if (ids.has(c.id)) c.id = `${c.id}-${ids.size}`; ids.add(c.id); }
    const firstDefault = cleaned.findIndex((c: any) => c.isDefault);
    cleaned.forEach((c: any, i: number) => { c.isDefault = cleaned.length > 0 && i === (firstDefault === -1 ? 0 : firstDefault); });
    // saved sizes are optional in the body: absent = leave the store's list alone (an older till that only knows templates), a list = replace it
    let sizes: Record<string, any>[] | undefined;
    if (body?.sizes !== undefined) {
      if (!Array.isArray(body.sizes) || body.sizes.length > 30) throw bad('LABEL_SIZE_INVALID', 'Send a list of at most 30 saved label sizes.');
      const list: Record<string, any>[] = body.sizes.map((x: any, i: number) => PosStoreSettingsService.cleanLabelSize(x, i));
      const sizeIds = new Set<string>();
      for (const c of list) { if (sizeIds.has(c.id)) c.id = `${c.id}-${sizeIds.size}`; sizeIds.add(c.id); }
      sizes = list;
    }
    const before: any = await this.r.posSettingsModel.findOne({ storeId }).select('labelTemplates labelSizes').lean();
    const now = new Date();
    await this.r.posSettingsModel.updateOne({ storeId }, { $set: { labelTemplates: cleaned, labelTemplatesUpdatedAt: now, ...(sizes ? { labelSizes: sizes } : {}) }, $setOnInsert: { storeId } }, { upsert: true });
    await this.r.posAuditLogModel.create([{ storeId, employeeId: a.employeeId ?? null, action: 'label_templates_updated', targetId: null, targetType: 'settings', metadata: { before: (before?.labelTemplates ?? []).map((x: any) => x.name), after: cleaned.map((x: any) => x.name), ...(sizes ? { sizesBefore: (before?.labelSizes ?? []).map((x: any) => x.name), sizesAfter: sizes.map((x: any) => x.name) } : {}) } }]);
    return { success: true, data: { templates: cleaned, sizes: sizes ?? before?.labelSizes ?? [], updatedAt: now.toISOString() } };
  }

  async get(req: Req, storeId: string, t: Tokens) {
    await this.pos.verifyStoreOwnership(storeId, req.user.userId);
    const a = await this.auth.authorize(req, { storeId, action: 'settings.approvalLimits.view', employeeToken: t.employee }); // managers + owner read
    return { success: true, data: { ...(await this.read(storeId)), timeZone: await this.pos.storeTz(storeId), canEdit: a.role === 'owner' } };
  }

  /** Owner only. Unknown keys and wrong types are refused (nothing is half-saved). */
  async update(req: Req, storeId: string, body: any, t: Tokens) {
    await this.pos.verifyStoreOwnership(storeId, req.user.userId);
    const a = await this.auth.authorize(req, { storeId, action: 'settings.store.edit', employeeToken: t.employee });
    const before = await this.read(storeId);
    const set: any = {};
    const bools = (src: any, defs: Record<string, any>, field: string, path: string) => {
      if (src === undefined) return;
      if (!src || typeof src !== 'object' || Array.isArray(src)) throw bad('INVALID_SETTINGS', `${field} must be an object`);
      for (const [k, v] of Object.entries(src)) {
        if (!(k in defs)) throw bad('INVALID_SETTINGS', `${field}.${k} is not a setting`);
        if (typeof defs[k] === 'boolean' && typeof v !== 'boolean') throw bad('INVALID_SETTINGS', `${field}.${k} must be true or false`);
        set[`${path}.${k}`] = v;
      }
    };
    const rc = body?.receipt;
    if (rc !== undefined) {
      const { header, footer, defaultPaperWidth, promoText, logoUrl: _logo, ...flags } = rc ?? {}; // logoUrl is read-only here (G5.6: set by the upload route)
      bools(flags, RECEIPT_DEFAULTS, 'receipt', 'receiptOptions');
      if (defaultPaperWidth !== undefined) { if (defaultPaperWidth !== 58 && defaultPaperWidth !== 80) throw bad('INVALID_SETTINGS', 'receipt.defaultPaperWidth must be 58 or 80'); set['receiptOptions.defaultPaperWidth'] = defaultPaperWidth; }
      if (promoText !== undefined) { if (promoText !== null && (typeof promoText !== 'string' || promoText.length > 200)) throw bad('INVALID_SETTINGS', 'receipt.promoText is at most 200 characters'); set['receiptOptions.promoText'] = promoText?.trim() || null; }
      for (const [k, v] of [['receiptHeader', header], ['receiptFooter', footer]] as const) if (v !== undefined) { if (v !== null && (typeof v !== 'string' || v.length > 300)) throw bad('INVALID_SETTINGS', `${k} is at most 300 characters`); set[k] = v?.trim() || null; }
    }
    bools(body?.alerts, ALERT_DEFAULTS, 'alerts', 'alertPrefs');
    const sec = body?.security;
    if (sec !== undefined) {
      const { autoLockMinutes, ...flags } = sec ?? {};
      bools(flags, SECURITY_DEFAULTS, 'security', 'securityPrefs');
      if (autoLockMinutes !== undefined) { if (!Number.isInteger(autoLockMinutes) || autoLockMinutes < 1 || autoLockMinutes > 240) throw bad('INVALID_SETTINGS', 'security.autoLockMinutes must be 1–240'); set.autoLockMinutes = autoLockMinutes; }
    }
    bools(body?.connectors, CONNECTOR_DEFAULTS, 'connectors', 'connectorPrefs');
    const pd = body?.priceDifference;
    if (pd !== undefined) {
      if (!pd || typeof pd !== 'object' || Array.isArray(pd)) throw bad('INVALID_SETTINGS', 'priceDifference must be an object');
      const cur = resolvePriceDifferenceSettings((await this.r.posSettingsModel.findOne({ storeId }).select('priceDifferenceSettings').lean() as any)?.priceDifferenceSettings);
      if (pd.percent !== undefined && !(typeof pd.percent === 'number' && pd.percent >= 0 && pd.percent <= 100)) throw bad('INVALID_SETTINGS', 'priceDifference.percent must be 0–100');
      if (pd.fixedMinor !== undefined && !(Number.isInteger(pd.fixedMinor) && pd.fixedMinor >= 0)) throw bad('INVALID_SETTINGS', 'priceDifference.fixedMinor must be a whole number of minor units, 0 or more');
      set.priceDifferenceSettings = { percent: pd.percent ?? cur.percent, fixedMinor: pd.fixedMinor ?? cur.fixedMinor };
    }
    // G6.1: a provider-dependent switch can only be turned ON when the server has a usable provider for it (production: none until a real
    // adapter is configured) — so a real store never runs with fiscal "pending" forever or a gateway that cannot charge
    if (body?.connectors?.fiscal === true && !providerUsable(fiscalProviderFor())) throw bad('PROVIDER_NOT_CONFIGURED', 'Fiscal invoices cannot be switched on yet: no tax-authority connection is configured on the server.');
    if (body?.connectors?.cardGateway === true && !providerUsable(cardGatewayFor())) throw bad('PROVIDER_NOT_CONFIGURED', 'In-app card payments cannot be switched on yet: no card provider is configured on the server.');
    const rl = body?.receiptLinks;
    if (rl !== undefined) {
      const days = rl?.days;
      if (days !== null && !(Number.isInteger(days) && days >= RECEIPT_LINK_MIN_DAYS && days <= 3650)) throw bad('INVALID_SETTINGS', `receiptLinks.days must be ${RECEIPT_LINK_MIN_DAYS}–3650 days, or null (= the return window, at least ${RECEIPT_LINK_MIN_DAYS})`);
      set.receiptLinkDays = days; set.receiptLinkDaysSince = new Date(); // links of sales made before this change keep their 30 days
    }
    if (!Object.keys(set).length) throw bad('NOTHING_TO_CHANGE', 'Nothing to change');
    await this.r.posSettingsModel.updateOne({ storeId }, { $set: set });
    const after = await this.read(storeId);
    await this.r.posAuditLogModel.create([{ storeId, employeeId: a.employeeId, action: 'store_settings_changed', targetId: storeId, targetType: 'settings', metadata: { changed: Object.keys(set), before: Object.fromEntries(Object.keys(set).map((k) => [k, pick(before, k)])), after: Object.fromEntries(Object.keys(set).map((k) => [k, pick(after, k)])) } }]);
    return this.get(req, storeId, t);
  }

  /**
   * G5.6 — the receipt logo (owner only). The file is checked by its content (JPEG / PNG / WebP, ≤ 2 MB), resized to at most 1024 px and stored;
   * tills download it and make a black-and-white (dithered) bitmap for their paper width. Audited (before / after URL).
   */
  async uploadReceiptLogo(req: Req, storeId: string, file: Express.Multer.File | undefined, t: Tokens) {
    await this.pos.verifyStoreOwnership(storeId, req.user.userId);
    const a = await this.auth.authorize(req, { storeId, action: 'settings.store.edit', employeeToken: t.employee });
    if (!file?.buffer) throw bad('FILE_REQUIRED', 'Choose a logo image');
    if (file.size > RECEIPT_LOGO_MAX_BYTES) throw bad('FILE_TOO_LARGE', 'The logo can be at most 2 MB');
    const mime = detectImageMime(file.buffer);
    if (!mime) throw bad('FILE_TYPE', 'Only JPEG, PNG or WebP images are accepted');
    if (!this.upload) throw bad('UPLOAD_UNAVAILABLE', 'Uploads are not available');
    const up = await this.upload.uploadFile({ ...file, mimetype: mime } as Express.Multer.File, { folder: `receipt-logos/${storeId}`, maxDimension: 1024 });
    return this.setLogo(req, storeId, a.employeeId, up.url, t, { mimeType: mime, fileSize: file.size });
  }

  async removeReceiptLogo(req: Req, storeId: string, t: Tokens) {
    await this.pos.verifyStoreOwnership(storeId, req.user.userId);
    const a = await this.auth.authorize(req, { storeId, action: 'settings.store.edit', employeeToken: t.employee });
    return this.setLogo(req, storeId, a.employeeId, null, t, {});
  }

  private async setLogo(req: Req, storeId: string, employeeId: string | null, url: string | null, t: Tokens, meta: Record<string, unknown>) {
    await this.r.posSettingsModel.updateOne({ storeId }, { $setOnInsert: { storeId } }, { upsert: true });
    const prev: any = await this.r.posSettingsModel.findOne({ storeId }).select('receiptLogoUrl').lean();
    await this.r.posSettingsModel.db.transaction(async (tx: any) => {
      await this.r.posSettingsModel.updateOne({ storeId }, { $set: { receiptLogoUrl: url } }, { session: tx });
      await this.r.posAuditLogModel.create([{ storeId, employeeId, action: url ? 'receipt_logo_changed' : 'receipt_logo_removed', targetId: storeId, targetType: 'settings', metadata: { before: prev?.receiptLogoUrl ?? null, after: url, ...meta } }], { session: tx });
    });
    return this.get(req, storeId, t);
  }

  /** Backup & sync read-out for the settings hub: the server's time, devices and when each was last seen, the latest audit seal. The device adds its own queues. */
  async syncStatus(req: Req, storeId: string, t: Tokens) {
    await this.pos.verifyStoreOwnership(storeId, req.user.userId);
    await this.auth.authorize(req, { storeId, action: 'settings.approvalLimits.view', employeeToken: t.employee });
    const devices: any[] = this.r.posDeviceModel ? await this.r.posDeviceModel.find({ storeId, revokedAt: null }).select('name lastSeenAt createdAt platform appVersion').sort({ lastSeenAt: -1 }).limit(50).lean() : [];
    const seal: any = this.r.posAuditSealModel ? await this.r.posAuditSealModel.findOne({ storeId }).sort({ day: -1 }).select('day sealedAt count').lean() : null;
    return { success: true, data: { serverTime: new Date(), timeZone: await this.pos.storeTz(storeId), devices: devices.map((d) => ({ id: String(d._id), name: d.name ?? null, platform: d.platform ?? null, appVersion: d.appVersion ?? null, lastSeenAt: d.lastSeenAt ?? null })), lastSeal: seal ? { day: seal.day, sealedAt: seal.sealedAt, records: seal.count } : null } };
  }
}
const pick = (o: any, path: string) => {
  const map: Record<string, string> = { receiptOptions: 'receipt', alertPrefs: 'alerts', securityPrefs: 'security', connectorPrefs: 'connectors', receiptLinkDays: 'receiptLinks.custom', priceDifferenceSettings: 'priceDifference', receiptLinkDaysSince: 'receiptLinks.since', receiptHeader: 'receipt.header', receiptFooter: 'receipt.footer', autoLockMinutes: 'security.autoLockMinutes' };
  const [head, ...rest] = path.split('.');
  const p = (map[head] ?? head).split('.').concat(rest);
  return p.reduce((x, k) => (x == null ? x : x[k]), o);
};
