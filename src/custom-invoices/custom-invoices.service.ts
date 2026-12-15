/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ModuleRef } from '@nestjs/core';
import { Cron } from '@nestjs/schedule';
import { OnEvent } from '@nestjs/event-emitter';
import { Model, Types } from 'mongoose';
import { randomBytes } from 'crypto';
import Stripe from 'stripe';
import { DatabaseService } from '../database/databaseservice';
import { UploadService } from '../upload/upload.service';
import { EmailService } from '../otp/services/email.service';
import { AdminConfigService } from '../admin-config/admin-config.service';
import { PlatformTaxService } from '../platform-tax/platform-tax.service';
import { pickPlatformTaxRate } from '../platform-tax/platform-tax.util';
import { escapeEmailText, solvexoEmail } from '../notifications/templates/notification-email.template';
import { fetchInvoiceLogo } from '../draft-orders/draft-order-invoice.util';
import { toStripeAmount } from '../common/stripe-amount.util';
import { ReceiptReader, RECEIPT_MIME } from '../plan-bank-transfer/receipt-reader';
import { checkReceipt, normTxn, ReceiptReading } from '../plan-bank-transfer/receipt-check.util';
import { buildCustomInvoicePdf, CustomInvoiceIssuer } from './custom-invoice-pdf.util';
import { cleanDiscount, cleanLines, cleanTaxRate, computeTotals, formatMoney, InvoiceInputError } from './custom-invoice-totals.util';
import {
  ClientSnapshot, CustomInvoice, CustomInvoiceClient, CustomInvoiceDocument, CustomInvoiceItem, CustomInvoiceSettings, INVOICE_CURRENCIES,
  InvoiceCurrency, PaymentMethods,
} from './custom-invoice.schemas';

const DAY = 86_400_000;
const PAYABLE: any[] = ['open', 'uncollectible'];
const MANUAL_METHODS = ['bank_transfer', 'cash', 'cheque', 'card_offline', 'other'] as const;
const MAX_RECEIPT_BYTES = 8 * 1024 * 1024;

export interface Actor { id: string; name: string | null }

/** What an admin sends when creating or editing an invoice (or a recurring schedule's template). */
export interface InvoiceInput {
  clientId?: string; currency?: string; lines?: unknown; discount?: unknown; taxRatePercent?: unknown; taxLabel?: string;
  daysUntilDue?: unknown; dueDate?: string | null; memo?: string; footer?: string; customFields?: unknown; internalNote?: string; paymentMethods?: Partial<PaymentMethods>;
}

const clip = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
const esc = (s: unknown) => escapeEmailText(s);
const reRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const fmtDate = (d: Date | string | null | undefined) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Karachi' }) : '');

/**
 * Custom invoices for services beyond the plan (Super Admin → Billing → Invoices). Stripe-style life cycle: a draft is
 * edited freely; finalizing numbers it, freezes the client and the amounts and gives it a secure pay link; the client pays
 * by card (Stripe) or, for PKR invoices, by bank transfer with a receipt finance confirms; finance can also mark it paid
 * by hand, void it or write it off.
 */
@Injectable()
export class CustomInvoicesService {
  private readonly log = new Logger(CustomInvoicesService.name);
  private readonly stripe: InstanceType<typeof Stripe> | null;

  constructor(
    @InjectModel(CustomInvoice.name) private readonly invoices: Model<CustomInvoiceDocument>,
    @InjectModel(CustomInvoiceClient.name) private readonly clients: Model<any>,
    @InjectModel(CustomInvoiceItem.name) private readonly items: Model<any>,
    @InjectModel(CustomInvoiceSettings.name) private readonly settingsModel: Model<any>,
    private readonly db: DatabaseService,
    private readonly reader: ReceiptReader,
    private readonly moduleRef: ModuleRef,
  ) {
    const key = process.env.STRIPE_SECRET_KEY;
    this.stripe = key ? new Stripe(key, { apiVersion: '2025-04-30.basil' as any }) : null;
  }

  private svc<T>(type: new (...args: any[]) => T): T | null { try { return this.moduleRef.get(type, { strict: false }); } catch { return null; } }
  private input<T>(fn: () => T): T { try { return fn(); } catch (e) { if (e instanceof InvoiceInputError) throw new BadRequestException(e.message); throw e; } }
  private payUrl(token: string | null) { return token ? `${(process.env.FRONTEND_URL || '').replace(/\/$/, '')}/invoice/${token}` : null; }
  private oid(id: string, what = 'Invoice') { if (!Types.ObjectId.isValid(id)) throw new NotFoundException(`${what} not found`); return id; }
  private ev(type: string, by?: Actor | null, note?: string | null) { return { type, at: new Date(), by: by?.name ?? by?.id ?? null, note: note ?? null }; }
  get cardConfigured() { return !!this.stripe; }

  // ── Settings ───────────────────────────────────────────────────────────────

  async settings(): Promise<any> {
    return (await this.settingsModel.findOne({ key: 'default' }).lean()) ?? {
      key: 'default', prefix: 'CINV', accent: '#D97757', logoUrl: null, supportEmail: '', supportPhone: '', website: '', daysUntilDue: 14,
      defaultMemo: '', defaultFooter: '', accountTitle: '', bankName: '', iban: '', accountNumber: '', qrImageUrl: null, reminders: true,
    };
  }

  /** The account PKR invoices are paid into: these settings, or else the company account (Finance → Payment details). QR: these settings, or the plan bank-transfer QR. */
  async bankAccount(): Promise<{ accountTitle: string; bankName: string; iban: string; accountNumber: string; qrImageUrl: string | null; from: 'own' | 'company' } | null> {
    const s = await this.settings();
    let qr = s.qrImageUrl ?? null;
    if (!qr) {
      const plan: any = await this.settingsModel.db.collection('plan_bank_transfer_settings').findOne({ key: 'default' }).catch(() => null);
      qr = plan?.qrImageUrl ?? null;
    }
    if (s.accountTitle && (s.iban || s.accountNumber)) return { accountTitle: s.accountTitle, bankName: s.bankName, iban: s.iban, accountNumber: s.accountNumber, qrImageUrl: qr, from: 'own' };
    const c: any = await this.svc(AdminConfigService)?.getManualPaymentConfig().catch(() => null);
    if (!c?.accountTitle || !(c.iban || c.accountNumber)) return null;
    return { accountTitle: c.accountTitle, bankName: c.bankName ?? '', iban: String(c.iban ?? '').replace(/\s+/g, '').toUpperCase(), accountNumber: c.accountNumber ?? '', qrImageUrl: qr, from: 'company' };
  }

  async getSettings() {
    const s = await this.settings();
    return { ...s, _id: undefined, bankInUse: await this.bankAccount(), cardConfigured: this.cardConfigured };
  }

  async saveSettings(adminId: string, body: Record<string, any>) {
    const set: Record<string, unknown> = { updatedBy: adminId };
    if (body.prefix !== undefined) {
      const p = clip(body.prefix, 8).toUpperCase();
      if (!/^[A-Z]{2,8}$/.test(p)) throw new BadRequestException('The number prefix must be 2 to 8 letters.');
      set.prefix = p;
    }
    if (body.accent !== undefined) {
      const a = clip(body.accent, 7);
      if (!/^#[0-9a-fA-F]{6}$/.test(a)) throw new BadRequestException('The brand colour must be a hex colour like #D97757.');
      set.accent = a;
    }
    for (const k of ['logoUrl', 'qrImageUrl'] as const) {
      if (body[k] === undefined) continue;
      const url = body[k] ? clip(body[k], 500) : null;
      if (url && !/^https:\/\//i.test(url)) throw new BadRequestException('Images must be https links.');
      set[k] = url;
    }
    if (body.supportEmail !== undefined) {
      const e = clip(body.supportEmail, 120).toLowerCase();
      if (e && !isEmail(e)) throw new BadRequestException('Enter a valid support email.');
      set.supportEmail = e;
    }
    if (body.supportPhone !== undefined) set.supportPhone = clip(body.supportPhone, 40);
    if (body.website !== undefined) set.website = clip(body.website, 120);
    if (body.daysUntilDue !== undefined) set.daysUntilDue = this.days(body.daysUntilDue);
    if (body.defaultMemo !== undefined) set.defaultMemo = clip(body.defaultMemo, 2000);
    if (body.defaultFooter !== undefined) set.defaultFooter = clip(body.defaultFooter, 2000);
    if (body.accountTitle !== undefined) set.accountTitle = clip(body.accountTitle, 120);
    if (body.bankName !== undefined) set.bankName = clip(body.bankName, 120);
    if (body.accountNumber !== undefined) set.accountNumber = clip(body.accountNumber, 30);
    if (body.iban !== undefined) {
      const iban = clip(body.iban, 40).replace(/\s+/g, '').toUpperCase();
      if (iban && !/^PK\d{2}[A-Z]{4}\d{16}$/.test(iban)) throw new BadRequestException('Enter a Pakistani IBAN: PK, 2 digits, 4 letters, 16 digits (24 characters).');
      set.iban = iban;
    }
    if (body.reminders !== undefined) set.reminders = !!body.reminders;
    await this.settingsModel.updateOne({ key: 'default' }, { $set: set }, { upsert: true });
    return this.getSettings();
  }

  /** The logo on invoices, or the bank QR clients scan: public images. */
  async saveImage(adminId: string, kind: 'logo' | 'qr', file: Express.Multer.File | undefined) {
    if (!file?.buffer?.length) throw new BadRequestException('Attach the image.');
    if (!['image/png', 'image/jpeg'].includes(file.mimetype)) throw new BadRequestException('Upload a PNG or JPG image (PDF invoices can only show these).');
    if (file.size > 3 * 1024 * 1024) throw new BadRequestException('The image must be smaller than 3 MB.');
    const up = await this.svc(UploadService)!.uploadFile(file, { folder: `platform/invoices/${kind}`, maxDimension: 1200 });
    await this.settingsModel.updateOne({ key: 'default' }, { $set: { [kind === 'logo' ? 'logoUrl' : 'qrImageUrl']: up.url, updatedBy: adminId } }, { upsert: true });
    return this.getSettings();
  }

  private days(v: unknown) {
    const d = Math.trunc(Number(v));
    if (!(d >= 0 && d <= 365)) throw new BadRequestException('Days until due must be 0 to 365.');
    return d;
  }

  // ── Clients ────────────────────────────────────────────────────────────────

  async listClients(q?: string) {
    const filter: Record<string, unknown> = { archived: false };
    if (q?.trim()) { const rx = new RegExp(reRx(q.trim().slice(0, 60)), 'i'); filter.$or = [{ name: rx }, { company: rx }, { email: rx }]; }
    const rows = await this.clients.find(filter).sort({ updatedAt: -1 }).limit(200).lean();
    return rows.map((c: any) => ({ ...c, _id: String(c._id) }));
  }

  /** Stores to bill (Super Admin picks a seller by store name). */
  async searchStores(q: string) {
    const term = clip(q, 60);
    if (term.length < 2) return [];
    const stores: any[] = await this.db.repositories.storeModel.find({ name: new RegExp(reRx(term), 'i'), isDelete: false }).select('name sellerId country').limit(10).lean();
    const sellers: any[] = await this.db.repositories.sellerModel.find({ _id: { $in: stores.map((s) => s.sellerId).filter((id) => Types.ObjectId.isValid(String(id))) } }).select('email').lean();
    const mail = new Map(sellers.map((s) => [String(s._id), s.email]));
    const existing: any[] = await this.clients.find({ storeId: { $in: stores.map((s) => String(s._id)) }, archived: false }).select('storeId').lean();
    const has = new Map(existing.map((c) => [c.storeId, String(c._id)]));
    return stores.map((s) => ({ storeId: String(s._id), name: s.name, email: mail.get(String(s.sellerId)) ?? '', country: s.country ?? '', clientId: has.get(String(s._id)) ?? null }));
  }

  private cleanClient(body: Record<string, any>, partial: boolean) {
    const out: Record<string, unknown> = {};
    const has = (k: string) => body[k] !== undefined || !partial;
    if (has('name')) { out.name = clip(body.name, 120); if (!out.name) throw new BadRequestException('Add the client name.'); }
    if (has('email')) { out.email = clip(body.email, 120).toLowerCase(); if (!isEmail(out.email as string)) throw new BadRequestException('Enter a valid email for the client.'); }
    if (has('cc')) {
      const cc = (Array.isArray(body.cc) ? body.cc : String(body.cc ?? '').split(/[,;\s]+/)).map((e: unknown) => clip(e, 120).toLowerCase()).filter(Boolean);
      if (cc.length > 5 || cc.some((e: string) => !isEmail(e))) throw new BadRequestException('CC takes up to 5 valid emails.');
      out.cc = cc;
    }
    if (has('company')) out.company = clip(body.company, 120);
    if (has('phone')) out.phone = clip(body.phone, 40);
    if (has('address')) out.address = (Array.isArray(body.address) ? body.address : String(body.address ?? '').split('\n')).map((l: unknown) => clip(l, 120)).filter(Boolean).slice(0, 6);
    if (has('country')) { out.country = clip(body.country, 2).toUpperCase(); if (out.country && !/^[A-Z]{2}$/.test(out.country as string)) throw new BadRequestException('Country must be a 2-letter code, e.g. PK.'); }
    if (has('taxId')) out.taxId = clip(body.taxId, 40);
    if (has('currency')) { out.currency = clip(body.currency || 'USD', 3).toUpperCase(); if (!(INVOICE_CURRENCIES as readonly string[]).includes(out.currency as string)) throw new BadRequestException('Currency must be USD or PKR.'); }
    if (has('notes')) out.notes = clip(body.notes, 1000);
    return out;
  }

  async createClient(body: Record<string, any>) {
    if (body.kind === 'store') {
      const storeId = this.oid(clip(body.storeId, 40), 'Store');
      const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('name sellerId country').lean();
      if (!store) throw new NotFoundException('Store not found');
      const existing: any = await this.clients.findOne({ storeId, archived: false }).lean();
      if (existing) return { ...existing, _id: String(existing._id) };
      const seller: any = await this.db.repositories.sellerModel.findById(store.sellerId).select('email name phone').lean();
      const country = String(store.country ?? '').toUpperCase();
      const data = this.cleanClient({ name: store.name, email: seller?.email, phone: seller?.phone ?? '', country, currency: country === 'PK' ? 'PKR' : 'USD', ...body, kind: undefined, storeId: undefined }, false);
      const c = await this.clients.create({ ...data, kind: 'store', storeId });
      return { ...c.toObject(), _id: String(c._id) };
    }
    const c = await this.clients.create({ ...this.cleanClient(body, false), kind: 'external', storeId: null });
    return { ...c.toObject(), _id: String(c._id) };
  }

  async updateClient(id: string, body: Record<string, any>) {
    const res = await this.clients.findOneAndUpdate({ _id: this.oid(id, 'Client') }, { $set: this.cleanClient(body, true) }, { new: true }).lean();
    if (!res) throw new NotFoundException('Client not found');
    return { ...res, _id: String((res as any)._id) };
  }

  async archiveClient(id: string) {
    await this.clients.updateOne({ _id: this.oid(id, 'Client') }, { $set: { archived: true } });
    return { ok: true };
  }

  private snapshot(c: any): ClientSnapshot {
    return { kind: c.kind, storeId: c.storeId ?? null, name: c.name, company: c.company ?? '', email: c.email, cc: c.cc ?? [], phone: c.phone ?? '', address: c.address ?? [], country: c.country ?? '', taxId: c.taxId ?? '' };
  }

  /** The tax to suggest for a client: the platform rate for a store's country, or for an outside client's country. */
  async suggestTax(clientId: string) {
    const c: any = await this.clients.findById(this.oid(clientId, 'Client')).lean();
    if (!c) throw new NotFoundException('Client not found');
    const tax = this.svc(PlatformTaxService);
    if (!tax) return { ratePercent: 0, label: '', reason: 'not_configured' };
    if (c.kind === 'store' && c.storeId) {
      const r = await tax.rateForStore(c.storeId);
      return r ? { ratePercent: r.ratePercent, label: r.label, reason: 'ok' } : { ratePercent: 0, label: '', reason: 'no_rate' };
    }
    const s: any = await tax.getSettings();
    const pick = pickPlatformTaxRate(s?.rates, c.country);
    return pick.rate ? { ratePercent: pick.rate.ratePercent, label: pick.rate.label, reason: 'ok' } : { ratePercent: 0, label: '', reason: pick.reason };
  }

  // ── Saved services (catalog) ───────────────────────────────────────────────

  async listItems() {
    const rows = await this.items.find({ archived: false }).sort({ name: 1 }).limit(500).lean();
    return rows.map((r: any) => ({ ...r, _id: String(r._id) }));
  }

  private cleanItem(body: Record<string, any>) {
    const name = clip(body.name, 200);
    if (!name) throw new BadRequestException('Add the service name.');
    const price = (v: unknown, cur: InvoiceCurrency) => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      if (!(n >= 0 && n <= 100_000_000)) throw new BadRequestException(`Enter a ${cur} price of 0 or more.`);
      return cur === 'PKR' ? Math.round(n) : Math.round(n * 100) / 100;
    };
    const priceUSD = price(body.priceUSD, 'USD'), pricePKR = price(body.pricePKR, 'PKR');
    if (priceUSD === null && pricePKR === null) throw new BadRequestException('Add a USD or a PKR price.');
    return { name, description: clip(body.description, 1000), priceUSD, pricePKR, unitLabel: clip(body.unitLabel, 20), taxable: body.taxable !== false };
  }

  async createItem(body: Record<string, any>) {
    const r = await this.items.create(this.cleanItem(body));
    return { ...r.toObject(), _id: String(r._id) };
  }

  async updateItem(id: string, body: Record<string, any>) {
    const r = await this.items.findOneAndUpdate({ _id: this.oid(id, 'Service') }, { $set: this.cleanItem(body) }, { new: true }).lean();
    if (!r) throw new NotFoundException('Service not found');
    return { ...r, _id: String((r as any)._id) };
  }

  async archiveItem(id: string) {
    await this.items.updateOne({ _id: this.oid(id, 'Service') }, { $set: { archived: true } });
    return { ok: true };
  }

  // ── Invoice content (shared by invoices and recurring schedules) ───────────

  /** Validates and prices an invoice / schedule body. `base` is the current document when editing. */
  async buildContent(body: InvoiceInput, base?: any) {
    const clientId = clip(body.clientId ?? base?.clientId, 40);
    const client: any = Types.ObjectId.isValid(clientId) ? await this.clients.findById(clientId).lean() : null;
    if (!client) throw new BadRequestException('Choose who the invoice is for.');
    const currency = clip(body.currency ?? base?.currency ?? client.currency ?? 'USD', 3).toUpperCase() as InvoiceCurrency;
    if (!(INVOICE_CURRENCIES as readonly string[]).includes(currency)) throw new BadRequestException('Currency must be USD or PKR.');
    const s = await this.settings();
    const lines = this.input(() => cleanLines(body.lines !== undefined ? body.lines : base?.lines ?? [], currency));
    const discount = this.input(() => cleanDiscount(body.discount !== undefined ? body.discount : base?.discount));
    const taxRatePercent = this.input(() => cleanTaxRate(body.taxRatePercent !== undefined ? body.taxRatePercent : base?.taxRatePercent ?? 0));
    const totals = computeTotals(lines, discount, taxRatePercent, currency);
    const pm = { ...(base?.paymentMethods ?? { card: true, bankTransfer: currency === 'PKR' }), ...(body.paymentMethods ?? {}) };
    const customFieldsRaw = body.customFields !== undefined ? body.customFields : base?.customFields ?? [];
    const customFields = (Array.isArray(customFieldsRaw) ? customFieldsRaw : []).slice(0, 4)
      .map((f: any) => ({ name: clip(f?.name, 40), value: clip(f?.value, 120) })).filter((f) => f.name && f.value);
    return {
      clientId: String(client._id), client: this.snapshot(client), currency, ...totals, discount, taxRatePercent,
      taxLabel: clip(body.taxLabel ?? base?.taxLabel ?? (taxRatePercent ? 'Tax' : ''), 40),
      daysUntilDue: body.daysUntilDue !== undefined ? this.days(body.daysUntilDue) : base?.daysUntilDue ?? s.daysUntilDue ?? 14,
      memo: clip(body.memo ?? base?.memo ?? s.defaultMemo ?? '', 2000),
      footer: clip(body.footer ?? base?.footer ?? s.defaultFooter ?? '', 2000),
      customFields,
      // Bank transfer is to a Pakistani account: PKR invoices only.
      paymentMethods: { card: !!pm.card, bankTransfer: currency === 'PKR' && !!pm.bankTransfer },
    };
  }

  /** Totals for the editor's live preview, without saving. */
  async preview(body: InvoiceInput) {
    const currency = clip(body.currency || 'USD', 3).toUpperCase() as InvoiceCurrency;
    if (!(INVOICE_CURRENCIES as readonly string[]).includes(currency)) throw new BadRequestException('Currency must be USD or PKR.');
    const lines = this.input(() => cleanLines(body.lines ?? [], currency));
    return computeTotals(lines, this.input(() => cleanDiscount(body.discount)), this.input(() => cleanTaxRate(body.taxRatePercent)), currency);
  }

  // ── Invoices ───────────────────────────────────────────────────────────────

  private overdue(inv: any, now = new Date()) { return PAYABLE.includes(inv.status) && !!inv.dueDate && new Date(inv.dueDate) < now; }

  private adminView(inv: any) {
    if (!inv) return null;
    const bp = inv.bankPayment ? { ...inv.bankPayment, receipt: undefined, hasReceipt: !!inv.bankPayment.receipt } : null;
    return { ...inv, _id: String(inv._id), publicToken: undefined, payUrl: this.payUrl(inv.publicToken), overdue: this.overdue(inv), bankPayment: bp };
  }

  async list(q: { status?: string; q?: string; clientId?: string; page?: number }) {
    const filter: Record<string, unknown> = {};
    const now = new Date();
    if (q.status === 'overdue') Object.assign(filter, { status: { $in: PAYABLE }, dueDate: { $lt: now } });
    else if (q.status === 'outstanding') filter.status = { $in: PAYABLE };
    else if (q.status === 'to_confirm') filter['bankPayment.status'] = 'in_review';
    else if (q.status && (['draft', 'open', 'paid', 'void', 'uncollectible'] as string[]).includes(q.status)) filter.status = q.status;
    if (q.clientId && Types.ObjectId.isValid(q.clientId)) filter.clientId = q.clientId;
    if (q.q?.trim()) { const rx = new RegExp(reRx(q.q.trim().slice(0, 60)), 'i'); filter.$or = [{ number: rx }, { 'client.name': rx }, { 'client.company': rx }, { 'client.email': rx }]; }
    const page = Math.max(1, Number(q.page) || 1);
    const [rows, total] = await Promise.all([
      this.invoices.find(filter).select('-events -lines').sort({ createdAt: -1 }).skip((page - 1) * 25).limit(25).lean(),
      this.invoices.countDocuments(filter),
    ]);
    return { rows: rows.map((r) => this.adminView(r)), total, page, pageSize: 25 };
  }

  /** The numbers at the top of the Invoices page, per currency. */
  async stats() {
    const now = new Date();
    const since = new Date(now.getTime() - 30 * DAY);
    const sum = (match: Record<string, unknown>) => this.invoices.aggregate([{ $match: match }, { $group: { _id: '$currency', amount: { $sum: '$total' }, count: { $sum: 1 } } }]);
    const [outstanding, overdue, paid30, drafts, toConfirm] = await Promise.all([
      sum({ status: { $in: PAYABLE } }), sum({ status: { $in: PAYABLE }, dueDate: { $lt: now } }), sum({ status: 'paid', paidAt: { $gte: since } }),
      this.invoices.countDocuments({ status: 'draft' }), this.invoices.countDocuments({ 'bankPayment.status': 'in_review' }),
    ]);
    const byCur = (rows: any[]) => Object.fromEntries(INVOICE_CURRENCIES.map((c) => { const r = rows.find((x) => x._id === c); return [c, { amount: r?.amount ?? 0, count: r?.count ?? 0 }]; }));
    return { outstanding: byCur(outstanding), overdue: byCur(overdue), paidLast30Days: byCur(paid30), drafts, toConfirm };
  }

  async get(id: string) {
    const inv = await this.invoices.findById(this.oid(id)).lean();
    if (!inv) throw new NotFoundException('Invoice not found');
    return this.adminView(inv);
  }

  async create(body: InvoiceInput, by: Actor, extra: Record<string, unknown> = {}) {
    const content = await this.buildContent(body);
    const inv = await this.invoices.create({ ...content, internalNote: clip(body.internalNote, 2000), status: 'draft', createdBy: by.id, events: [this.ev('created', by)], ...extra });
    return this.adminView(inv.toObject());
  }

  /** A draft: everything can change. Sent (open) invoices: only the due date and the texts, like Stripe. */
  async update(id: string, body: InvoiceInput, by: Actor) {
    const inv: any = await this.invoices.findById(this.oid(id)).lean();
    if (!inv) throw new NotFoundException('Invoice not found');
    if (inv.status === 'draft') {
      const content = await this.buildContent(body, inv);
      const set = { ...content, ...(body.internalNote !== undefined ? { internalNote: clip(body.internalNote, 2000) } : {}) };
      const res = await this.invoices.updateOne({ _id: inv._id, status: 'draft' }, { $set: set });
      if (!res.matchedCount) throw new BadRequestException('This invoice was finalized a moment ago. Reload it.');
      return this.get(id);
    }
    if (!PAYABLE.includes(inv.status)) throw new BadRequestException('A paid or void invoice cannot be changed.');
    const priced = ['clientId', 'currency', 'lines', 'discount', 'taxRatePercent', 'paymentMethods'].filter((k) => (body as any)[k] !== undefined);
    if (priced.length) throw new BadRequestException('A finalized invoice keeps its client and amounts. Void it and duplicate it to change them.');
    const set: Record<string, unknown> = {};
    if (body.memo !== undefined) set.memo = clip(body.memo, 2000);
    if (body.footer !== undefined) set.footer = clip(body.footer, 2000);
    if (body.internalNote !== undefined) set.internalNote = clip(body.internalNote, 2000);
    if (body.taxLabel !== undefined) set.taxLabel = clip(body.taxLabel, 40);
    if (body.customFields !== undefined) set.customFields = (Array.isArray(body.customFields) ? body.customFields : []).slice(0, 4).map((f: any) => ({ name: clip(f?.name, 40), value: clip(f?.value, 120) })).filter((f) => f.name && f.value);
    if (body.dueDate !== undefined) {
      const d = body.dueDate ? new Date(body.dueDate) : null;
      if (!d || Number.isNaN(d.getTime())) throw new BadRequestException('Enter a valid due date.');
      set.dueDate = d; set.remindersSent = [];
    }
    await this.invoices.updateOne({ _id: inv._id }, { $set: set, $push: { events: this.ev('edited', by) } });
    return this.get(id);
  }

  async remove(id: string) {
    const res = await this.invoices.deleteOne({ _id: this.oid(id), status: 'draft' });
    if (!res.deletedCount) throw new BadRequestException('Only a draft can be deleted. Void a finalized invoice instead.');
    return { ok: true };
  }

  async duplicate(id: string, by: Actor) {
    const inv: any = await this.invoices.findById(this.oid(id)).lean();
    if (!inv) throw new NotFoundException('Invoice not found');
    return this.create({ ...inv, clientId: inv.clientId, dueDate: undefined }, by);
  }

  private async nextNumber(prefix: string) {
    const ym = new Date().toISOString().slice(0, 7).replace('-', '');
    const counter: any = await this.db.repositories.subscriptionCounterModel.findOneAndUpdate({ _id: `custom-invoice-${ym}` as any }, { $inc: { seq: 1 } }, { upsert: true, new: true });
    return `${prefix || 'CINV'}-${ym}-${String(counter.seq).padStart(6, '0')}`;
  }

  /** Draft → open: numbered, the client and amounts frozen, a secure pay link made. */
  async finalize(id: string, by: Actor) {
    const inv: any = await this.invoices.findById(this.oid(id)).lean();
    if (!inv) throw new NotFoundException('Invoice not found');
    if (inv.status !== 'draft') throw new BadRequestException('This invoice is already finalized.');
    const content = await this.buildContent({}, inv); // fresh client details and totals
    if (!content.lines.length) throw new BadRequestException('Add at least one line before finalizing.');
    if (!(content.total > 0)) throw new BadRequestException('The invoice total must be above 0.');
    const s = await this.settings();
    const now = new Date();
    const number = await this.nextNumber(s.prefix);
    const res = await this.invoices.updateOne({ _id: inv._id, status: 'draft' }, {
      $set: { ...content, status: 'open', number, publicToken: randomBytes(24).toString('hex'), issueDate: now, finalizedAt: now, dueDate: new Date(now.getTime() + content.daysUntilDue * DAY) },
      $push: { events: this.ev('finalized', by, number) },
    });
    if (!res.modifiedCount) throw new BadRequestException('This invoice was finalized a moment ago.');
    return this.get(id);
  }

  // ── PDF and email ──────────────────────────────────────────────────────────

  private async issuer(): Promise<CustomInvoiceIssuer> {
    const s = await this.settings();
    const tax: any = await this.svc(PlatformTaxService)?.getSettings().catch(() => null);
    return {
      name: 'Solvexo', legalName: tax?.legalName ?? '', address: tax?.address ?? '', ntn: tax?.ntn ?? '', strn: tax?.strn ?? '',
      email: s.supportEmail ?? '', phone: s.supportPhone ?? '', website: s.website || 'www.solvexo.store', accent: s.accent ?? '#D97757',
      logo: await fetchInvoiceLogo(s.logoUrl || 'https://www.solvexo.store/brand/solvexo-logo.png'),
    };
  }

  async pdf(inv: any): Promise<{ buffer: Buffer; filename: string }> {
    const showBank = PAYABLE.includes(inv.status) && inv.currency === 'PKR' && inv.paymentMethods?.bankTransfer;
    const bank = showBank ? await this.bankAccount() : null;
    const discountLabel = inv.discount?.type === 'percent' ? `Discount (${inv.discount.value}%)` : 'Discount';
    const buffer = await buildCustomInvoicePdf({
      number: inv.number ?? 'Draft', status: inv.status, currency: inv.currency, issueDate: inv.issueDate, dueDate: inv.dueDate, daysUntilDue: inv.daysUntilDue ?? null, paidAt: inv.paidAt,
      client: inv.client, lines: inv.lines ?? [], subtotal: inv.subtotal, discountAmount: inv.discountAmount, discountLabel, taxAmount: inv.taxAmount,
      taxLabel: inv.taxAmount > 0 ? `${inv.taxLabel || 'Tax'} (${inv.taxRatePercent}%)` : '', total: inv.total, memo: inv.memo ?? '', footer: inv.footer ?? '',
      customFields: inv.customFields ?? [], payUrl: this.payUrl(inv.publicToken), bank,
    }, await this.issuer());
    return { buffer, filename: `Invoice-${inv.number ?? 'draft'}.pdf` };
  }

  async adminPdf(id: string) {
    const inv: any = await this.invoices.findById(this.oid(id)).lean();
    if (!inv) throw new NotFoundException('Invoice not found');
    return this.pdf(inv);
  }

  private async mail(inv: any, subject: string, title: string, bodyHtml: string, opts: { cta?: string; attachPdf?: boolean; to?: string[] } = {}) {
    const email = this.svc(EmailService);
    if (!email) return false;
    const s = await this.settings();
    const url = this.payUrl(inv.publicToken);
    const html = solvexoEmail(title, bodyHtml, { cta: opts.cta && url ? { label: opts.cta, url } : undefined, note: s.supportEmail ? `Questions about this invoice? Reply to this email or write to ${s.supportEmail}.` : null });
    const file = opts.attachPdf ? await this.pdf(inv) : null;
    const attachments = file ? [{ filename: file.filename, content: file.buffer, contentType: 'application/pdf' }] : undefined;
    let ok = false;
    for (const to of opts.to ?? [inv.client.email, ...(inv.client.cc ?? [])]) {
      try { ok = (await email.sendMail(to, subject, html, s.supportEmail || null, undefined, attachments, 'Solvexo Billing')) || ok; }
      catch (e: any) { this.log.warn(`Invoice email to ${inv.number} recipient failed: ${e?.message}`); }
    }
    return ok;
  }

  private summaryHtml(inv: any) {
    const due = inv.dueDate ? ` due <b>${esc(fmtDate(inv.dueDate))}</b>` : '';
    return `<p style="font-size:24px;font-weight:bold;margin:0 0 4px">${esc(formatMoney(inv.total, inv.currency))}</p><p style="margin:0 0 16px;color:#555">Invoice ${esc(inv.number)}${due}</p>`;
  }

  /** Emails the invoice (with the PDF) and the pay link. A draft is finalized first. */
  async send(id: string, by: Actor, body: { message?: string } = {}) {
    let inv: any = await this.invoices.findById(this.oid(id)).lean();
    if (!inv) throw new NotFoundException('Invoice not found');
    if (inv.status === 'draft') { await this.finalize(id, by); inv = await this.invoices.findById(id).lean(); }
    if (!PAYABLE.includes(inv.status) && inv.status !== 'paid') throw new BadRequestException('A void invoice cannot be sent.');
    const note = clip(body.message, 1000);
    const paid = inv.status === 'paid';
    const ok = await this.mail(inv, paid ? `Receipt for invoice ${inv.number} from Solvexo` : `Invoice ${inv.number} from Solvexo`, paid ? 'Thank you for your payment' : 'You have a new invoice',
      `<p>Hi ${esc(inv.client.name)},</p>${note ? `<p>${esc(note).replace(/\n/g, '<br>')}</p>` : ''}${this.summaryHtml(inv)}<p>${paid ? 'The paid invoice is attached.' : 'The invoice is attached. You can pay it online by card' + (inv.paymentMethods?.bankTransfer ? ' or by bank transfer' : '') + '.'}</p>`,
      { cta: paid ? undefined : 'View and pay invoice', attachPdf: true });
    if (!ok) throw new BadRequestException('The email could not be sent. Check the email settings and try again.');
    await this.invoices.updateOne({ _id: inv._id }, { $set: { sentAt: new Date() }, $push: { events: this.ev('sent', by, [inv.client.email, ...(inv.client.cc ?? [])].join(', ')) } });
    return this.get(id);
  }

  // ── Status changes by finance ──────────────────────────────────────────────

  async void(id: string, by: Actor, reason?: string) {
    const inv: any = await this.invoices.findById(this.oid(id)).lean();
    if (!inv) throw new NotFoundException('Invoice not found');
    if (inv.bankPayment?.status === 'in_review') throw new BadRequestException('A bank transfer receipt is waiting. Confirm or reject it first.');
    const res = await this.invoices.updateOne({ _id: inv._id, status: { $in: PAYABLE } }, { $set: { status: 'void', voidedAt: new Date() }, $push: { events: this.ev('voided', by, clip(reason, 300) || null) } });
    if (!res.modifiedCount) throw new BadRequestException('Only an unpaid, finalized invoice can be voided.');
    if (this.stripe && inv.stripePaymentIntentId) await this.stripe.paymentIntents.cancel(inv.stripePaymentIntentId).catch(() => null);
    return this.get(id);
  }

  async markUncollectible(id: string, by: Actor) {
    const res = await this.invoices.updateOne({ _id: this.oid(id), status: 'open' }, { $set: { status: 'uncollectible', uncollectibleAt: new Date() }, $push: { events: this.ev('uncollectible', by) } });
    if (!res.modifiedCount) throw new BadRequestException('Only an open invoice can be marked uncollectible.');
    return this.get(id);
  }

  /** Paid outside the system (cash, cheque, a transfer finance saw in the bank…). */
  async markPaid(id: string, by: Actor, body: { method?: string; reference?: string; paidAt?: string; note?: string }) {
    const method = String(body.method ?? '');
    if (!(MANUAL_METHODS as readonly string[]).includes(method)) throw new BadRequestException('Choose how it was paid.');
    const paidAt = body.paidAt ? new Date(body.paidAt) : new Date();
    if (Number.isNaN(paidAt.getTime()) || paidAt.getTime() > Date.now() + DAY) throw new BadRequestException('Enter a valid payment date.');
    const inv: any = await this.invoices.findById(this.oid(id)).lean();
    if (!inv) throw new NotFoundException('Invoice not found');
    if (inv.bankPayment?.status === 'in_review') throw new BadRequestException('A bank transfer receipt is waiting. Confirm it instead.');
    const res = await this.invoices.updateOne({ _id: inv._id, status: { $in: PAYABLE } }, {
      $set: { status: 'paid', paidAt, paymentMethodType: method, paymentReference: clip(body.reference, 80) || null },
      $push: { events: this.ev('marked_paid', by, [method, clip(body.reference, 80), clip(body.note, 300)].filter(Boolean).join(' · ')) },
    });
    if (!res.modifiedCount) throw new BadRequestException('Only an unpaid, finalized invoice can be marked paid.');
    if (this.stripe && inv.stripePaymentIntentId) await this.stripe.paymentIntents.cancel(inv.stripePaymentIntentId).catch(() => null);
    return this.get(id);
  }

  // ── The client's page (public, by secure link) ─────────────────────────────

  private async byToken(token: string) {
    const t = String(token ?? '');
    if (!/^[0-9a-f]{48}$/.test(t)) throw new NotFoundException('Invoice not found');
    const inv: any = await this.invoices.findOne({ publicToken: t, status: { $ne: 'draft' } }).lean();
    if (!inv) throw new NotFoundException('Invoice not found');
    return inv;
  }

  async publicView(token: string) {
    const inv = await this.byToken(token);
    if (!inv.viewedAt) await this.invoices.updateOne({ _id: inv._id, viewedAt: null }, { $set: { viewedAt: new Date() }, $push: { events: this.ev('viewed') } });
    const s = await this.settings();
    const payable = PAYABLE.includes(inv.status);
    const bank = payable && inv.currency === 'PKR' && inv.paymentMethods?.bankTransfer ? await this.bankAccount() : null;
    const tax: any = await this.svc(PlatformTaxService)?.getSettings().catch(() => null);
    const bp = inv.bankPayment;
    return {
      number: inv.number, status: inv.status, overdue: this.overdue(inv), currency: inv.currency,
      issueDate: inv.issueDate, dueDate: inv.dueDate, paidAt: inv.paidAt, paymentMethodType: inv.paymentMethodType,
      issuer: { name: 'Solvexo', legalName: tax?.legalName ?? '', address: tax?.address ?? '', ntn: tax?.ntn ?? '', email: s.supportEmail ?? '', phone: s.supportPhone ?? '', website: s.website ?? '', accent: s.accent, logoUrl: s.logoUrl ?? null },
      client: { name: inv.client.name, company: inv.client.company, email: inv.client.email, address: inv.client.address, taxId: inv.client.taxId },
      lines: (inv.lines ?? []).map((l: any) => ({ description: l.description, details: l.details, quantity: l.quantity, unitLabel: l.unitLabel, unitAmount: l.unitAmount, discountPercent: l.discountPercent, amount: l.amount })),
      subtotal: inv.subtotal, discount: inv.discount, discountAmount: inv.discountAmount, taxLabel: inv.taxLabel, taxRatePercent: inv.taxRatePercent, taxAmount: inv.taxAmount, total: inv.total,
      memo: inv.memo, footer: inv.footer, customFields: inv.customFields ?? [],
      pay: {
        card: payable && !!inv.paymentMethods?.card && this.cardConfigured && bp?.status !== 'in_review',
        bank: bank && bp?.status !== 'in_review' ? { accountTitle: bank.accountTitle, bankName: bank.bankName, iban: bank.iban, accountNumber: bank.accountNumber, qrImageUrl: bank.qrImageUrl, reference: inv.number } : null,
        bankPayment: bp ? { status: bp.status, submittedAt: bp.submittedAt, rejectReason: bp.status === 'rejected' ? bp.rejectReason ?? null : null } : null,
      },
    };
  }

  async publicPdf(token: string) { return this.pdf(await this.byToken(token)); }

  /** Starts (or resumes) a card payment for the full amount due. */
  async createCardPayment(token: string) {
    const inv = await this.byToken(token);
    if (!this.stripe) throw new BadRequestException('Card payments are not available right now. Use another way to pay or contact us.');
    if (!PAYABLE.includes(inv.status)) throw new BadRequestException(inv.status === 'paid' ? 'This invoice is already paid.' : 'This invoice can no longer be paid.');
    if (!inv.paymentMethods?.card) throw new BadRequestException('This invoice cannot be paid by card.');
    if (inv.bankPayment?.status === 'in_review') throw new BadRequestException('Your bank transfer is being confirmed. You do not need to pay again.');
    const amount = toStripeAmount(inv.total, inv.currency);
    if (inv.stripePaymentIntentId) {
      const pi = await this.stripe.paymentIntents.retrieve(inv.stripePaymentIntentId).catch(() => null);
      if (pi?.status === 'succeeded') { await this.markPaidByCard(pi); return { paid: true }; }
      if (pi && pi.amount === amount && ['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(pi.status)) {
        return { clientSecret: pi.client_secret, amount: inv.total, currency: inv.currency };
      }
    }
    const pi = await this.stripe.paymentIntents.create({
      amount, currency: inv.currency.toLowerCase(), description: `Invoice ${inv.number}`, receipt_email: inv.client.email,
      metadata: { purpose: 'custom_invoice', customInvoiceId: String(inv._id), invoiceNumber: inv.number },
      automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
    }, { idempotencyKey: `cinv_${inv._id}_${amount}_${inv.stripePaymentIntentId ?? 'first'}` });
    await this.invoices.updateOne({ _id: inv._id }, { $set: { stripePaymentIntentId: pi.id } });
    return { clientSecret: pi.client_secret, amount: inv.total, currency: inv.currency };
  }

  /** After the card form says it worked: checked with Stripe, never on the browser's word. */
  async confirmCardPayment(token: string) {
    const inv = await this.byToken(token);
    if (inv.status === 'paid') return { paid: true };
    if (!this.stripe || !inv.stripePaymentIntentId) throw new BadRequestException('No card payment was started for this invoice.');
    const pi = await this.stripe.paymentIntents.retrieve(inv.stripePaymentIntentId);
    if (pi.status !== 'succeeded') throw new BadRequestException(pi.status === 'processing' ? 'Your payment is processing. This page updates once it completes.' : 'The payment did not go through. Try again or use another card.');
    await this.markPaidByCard(pi);
    return { paid: true };
  }

  @OnEvent('stripe.payment_intent.succeeded')
  async onPaymentIntentSucceeded(pi: any) {
    if (!pi?.metadata?.customInvoiceId) return;
    await this.markPaidByCard(pi).catch((e) => this.log.error(`Custom invoice card payment ${pi.id} not applied: ${e?.message}`));
  }

  private async markPaidByCard(pi: any) {
    const id = String(pi?.metadata?.customInvoiceId ?? '');
    if (!Types.ObjectId.isValid(id)) return;
    const inv: any = await this.invoices.findById(id).lean();
    if (!inv) return;
    if (pi.amount !== toStripeAmount(inv.total, inv.currency) || String(pi.currency).toUpperCase() !== inv.currency) {
      this.log.error(`Card payment ${pi.id} for invoice ${inv.number} does not match the amount due; not applied.`);
      return;
    }
    const res = await this.invoices.updateOne({ _id: inv._id, status: { $in: PAYABLE } }, {
      $set: { status: 'paid', paidAt: new Date((pi.created ?? Date.now() / 1000) * 1000), paymentMethodType: 'card', paymentReference: pi.id, stripePaymentIntentId: pi.id },
      $push: { events: this.ev('paid', null, `Card ${pi.id}`) },
    });
    if (!res.modifiedCount) {
      // Already paid another way (or voided) and the card went through too: finance must refund it.
      if (inv.paymentReference !== pi.id) {
        await this.invoices.updateOne({ _id: inv._id, 'events.note': { $ne: `Refund needed: card ${pi.id}` } }, { $push: { events: this.ev('needs_refund', null, `Refund needed: card ${pi.id}`) } });
        this.log.warn(`Invoice ${inv.number} (${inv.status}) also received card payment ${pi.id}: refund it in Stripe.`);
      }
      return;
    }
    void this.paidEmails(id);
  }

  private async paidEmails(id: string) {
    const inv: any = await this.invoices.findById(id).lean();
    if (!inv) return;
    await this.mail(inv, `Receipt for invoice ${inv.number} from Solvexo`, 'Payment received',
      `<p>Hi ${esc(inv.client.name)},</p><p>Thank you. We received your payment for invoice ${esc(inv.number)}.</p>${this.summaryHtml({ ...inv, dueDate: null })}<p>The paid invoice is attached.</p>`, { attachPdf: true });
    const s = await this.settings();
    if (s.supportEmail) await this.mail(inv, `Invoice ${inv.number} paid`, 'Invoice paid', `<p>${esc(inv.client.company || inv.client.name)} paid invoice ${esc(inv.number)}: <b>${esc(formatMoney(inv.total, inv.currency))}</b> (${esc(inv.paymentMethodType)}).</p>`, { to: [s.supportEmail] });
  }

  // ── Bank transfer (PKR) ─────────────────────────────────────────────────────

  /** The client uploads the transfer receipt; it is read and checked, then waits for finance to confirm against the bank. */
  async submitBankReceipt(token: string, file: Express.Multer.File | undefined, typed: { transactionId?: string; amountPKR?: string; paidAt?: string }) {
    const inv = await this.byToken(token);
    if (!PAYABLE.includes(inv.status)) throw new BadRequestException(inv.status === 'paid' ? 'This invoice is already paid.' : 'This invoice can no longer be paid.');
    if (inv.currency !== 'PKR' || !inv.paymentMethods?.bankTransfer) throw new BadRequestException('This invoice cannot be paid by bank transfer.');
    if (inv.bankPayment?.status === 'in_review') throw new BadRequestException('A receipt is already being confirmed.');
    if (!file?.buffer?.length) throw new BadRequestException('Attach the receipt (a screenshot, photo or PDF).');
    if (file.size > MAX_RECEIPT_BYTES) throw new BadRequestException('The receipt must be smaller than 8 MB.');
    if (!(RECEIPT_MIME as readonly string[]).includes(file.mimetype)) throw new BadRequestException('Upload a JPG, PNG, WebP or PDF receipt.');
    const bank = await this.bankAccount();
    if (!bank) throw new BadRequestException('Bank transfer is not available right now. Contact us.');

    const typedClean = {
      transactionId: typed.transactionId ? clip(typed.transactionId, 80) : null,
      amountPKR: typed.amountPKR !== undefined && typed.amountPKR !== '' ? Number(typed.amountPKR) : null,
      paidAt: typed.paidAt ? clip(typed.paidAt, 40) : null,
    };
    const ai = await this.reader.read(file);
    const reading: ReceiptReading = ai
      ? { ...ai, transactionId: ai.transactionId ?? typedClean.transactionId }
      : { amountPKR: typedClean.amountPKR, transactionId: typedClean.transactionId, paidAt: typedClean.paidAt, toAccountHint: null, reference: null };
    const txnKey = normTxn(reading.transactionId) || null;
    // A transaction pays one thing: another invoice or a plan payment already using it is a duplicate.
    const duplicate = !!txnKey && (
      !!(await this.invoices.exists({ 'bankPayment.txnKey': txnKey, _id: { $ne: inv._id } }))
      || !!(await this.invoices.db.collection('plan_bank_payments').findOne({ txnKey }, { projection: { _id: 1 } }).catch(() => null))
    );
    const check = checkReceipt(reading, {
      amountPKR: inv.total, reference: inv.number, accountTitle: bank.accountTitle,
      accountLast4: String(bank.iban || bank.accountNumber).replace(/\D/g, '').slice(-4), createdAt: new Date(inv.finalizedAt ?? inv.createdAt), now: new Date(),
    }, { duplicate, readByAi: !!ai });
    // A receipt the reader understood and that fails the checks (or a reused transaction): the client is told why, nothing is stored.
    if (duplicate || (ai && !check.ok)) return { accepted: false, problems: check.problems.filter((p) => p.blocking).map((p) => p.message) };

    const stored = await this.svc(UploadService)!.uploadPrivateFile(file, `private/invoice-receipts/${inv._id}`);
    const bankPayment = {
      status: 'in_review', receipt: { publicId: stored.publicId, resourceType: stored.resourceType, mimeType: stored.mimeType, fileName: stored.fileName },
      reading, readByAi: !!ai, typed: typedClean, problems: check.problems, txnKey, submittedAt: new Date(),
    };
    try {
      const res = await this.invoices.updateOne({ _id: inv._id, status: { $in: PAYABLE }, 'bankPayment.status': { $ne: 'in_review' } }, { $set: { bankPayment }, $push: { events: this.ev('bank_receipt', null, reading.transactionId ?? null) } });
      if (!res.modifiedCount) throw new BadRequestException('This invoice changed a moment ago. Reload the page.');
    } catch (e: any) {
      if (e?.code === 11000) return { accepted: false, problems: ['This transaction ID was already used for another payment.'] };
      throw e;
    }
    const s = await this.settings();
    if (s.supportEmail) void this.mail(inv, `Bank receipt to confirm: invoice ${inv.number}`, 'A bank transfer receipt is waiting',
      `<p>${esc(inv.client.company || inv.client.name)} uploaded a bank transfer receipt for invoice ${esc(inv.number)} (${esc(formatMoney(inv.total, inv.currency))}). Confirm it in Super Admin → Billing → Invoices once the money is in the bank.</p>`, { to: [s.supportEmail] });
    return { accepted: true, problems: [] };
  }

  async receiptLink(id: string) {
    const inv: any = await this.invoices.findById(this.oid(id)).select('bankPayment').lean();
    if (!inv?.bankPayment?.receipt) throw new NotFoundException('No receipt');
    const r = inv.bankPayment.receipt;
    return { url: this.svc(UploadService)!.generateExpiringPrivateUrl(r.publicId, r.resourceType, 300, { inline: true }), mimeType: r.mimeType };
  }

  /** Finance found the transfer in the bank. */
  async approveBankPayment(id: string, by: Actor) {
    const inv: any = await this.invoices.findById(this.oid(id)).lean();
    if (!inv) throw new NotFoundException('Invoice not found');
    if (inv.bankPayment?.status !== 'in_review') throw new BadRequestException('No bank transfer is waiting on this invoice.');
    const r = inv.bankPayment.reading ?? {};
    const paidAt = r.paidAt && !Number.isNaN(Date.parse(r.paidAt)) ? new Date(r.paidAt) : new Date(inv.bankPayment.submittedAt);
    const res = await this.invoices.updateOne({ _id: inv._id, status: { $in: PAYABLE }, 'bankPayment.status': 'in_review' }, {
      $set: { status: 'paid', paidAt, paymentMethodType: 'bank_transfer', paymentReference: r.transactionId ?? inv.number, 'bankPayment.status': 'approved', 'bankPayment.decidedAt': new Date(), 'bankPayment.decidedBy': by },
      $push: { events: this.ev('bank_confirmed', by) },
    });
    if (!res.modifiedCount) throw new BadRequestException('Someone else decided this payment a moment ago.');
    if (this.stripe && inv.stripePaymentIntentId) await this.stripe.paymentIntents.cancel(inv.stripePaymentIntentId).catch(() => null);
    void this.paidEmails(id);
    return this.get(id);
  }

  /** Not in the bank (or wrong): the invoice stays unpaid and the client is told why, with the link to pay again. */
  async rejectBankPayment(id: string, by: Actor, reason: string) {
    const why = clip(reason, 300);
    if (why.length < 3) throw new BadRequestException('Say why the payment is rejected; the client sees it.');
    const inv: any = await this.invoices.findById(this.oid(id)).lean();
    if (!inv) throw new NotFoundException('Invoice not found');
    const res = await this.invoices.updateOne({ _id: inv._id, 'bankPayment.status': 'in_review' }, {
      $set: { 'bankPayment.status': 'rejected', 'bankPayment.txnKey': null, 'bankPayment.rejectReason': why, 'bankPayment.decidedAt': new Date(), 'bankPayment.decidedBy': by },
      $push: { events: this.ev('bank_rejected', by, why) },
    });
    if (!res.modifiedCount) throw new BadRequestException('No bank transfer is waiting on this invoice.');
    void this.mail(inv, `Your payment for invoice ${inv.number} could not be confirmed`, 'We could not confirm your transfer',
      `<p>Hi ${esc(inv.client.name)},</p><p>We could not confirm the bank transfer for invoice ${esc(inv.number)} (${esc(formatMoney(inv.total, inv.currency))}).</p><p>Reason: ${esc(why)}</p><p>Open the invoice to upload the correct receipt or pay another way.</p>`, { cta: 'Open invoice' });
    return this.get(id);
  }

  // ── Seller dashboard ───────────────────────────────────────────────────────

  /** Settings → Billing → Service invoices: what Solvexo invoiced this store (beyond the plan). */
  async listForStore(storeId: string, sellerId: string) {
    if (!Types.ObjectId.isValid(storeId)) throw new NotFoundException('Store not found');
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('sellerId').lean();
    if (!store) throw new NotFoundException('Store not found');
    if (String(store.sellerId) !== String(sellerId)) throw new ForbiddenException('Not your store');
    const rows: any[] = await this.invoices.find({ 'client.storeId': storeId, status: { $ne: 'draft' } }).select('number status currency total issueDate dueDate paidAt publicToken lines.description bankPayment.status').sort({ issueDate: -1 }).limit(100).lean();
    return rows.map((r) => ({
      _id: String(r._id), number: r.number, status: r.status, overdue: this.overdue(r), currency: r.currency, total: r.total, issueDate: r.issueDate, dueDate: r.dueDate, paidAt: r.paidAt,
      summary: (r.lines ?? []).map((l: any) => l.description).slice(0, 3).join(', '), payUrl: this.payUrl(r.publicToken), awaitingConfirmation: r.bankPayment?.status === 'in_review',
    }));
  }

  // ── Reminders ──────────────────────────────────────────────────────────────

  /** Which reminder an unpaid invoice is due for today: 3 days before, on/after the due date, a week late. */
  static reminderFor(dueDate: Date, now: Date): 'before3' | 'due' | 'after7' | null {
    const t = now.getTime(), due = dueDate.getTime();
    if (t >= due + 7 * DAY) return 'after7';
    if (t >= due) return 'due';
    if (t >= due - 3 * DAY) return 'before3';
    return null;
  }

  @Cron('15 10 * * *')
  async sendReminders(now: Date = new Date()) {
    const s = await this.settings();
    if (!s.reminders) return { sent: 0 };
    const rows: any[] = await this.invoices.find({ status: 'open', sentAt: { $ne: null }, dueDate: { $ne: null, $lte: new Date(now.getTime() + 3 * DAY) }, 'bankPayment.status': { $ne: 'in_review' } }).limit(500).lean();
    let sent = 0;
    for (const inv of rows) {
      const key = CustomInvoicesService.reminderFor(new Date(inv.dueDate), now);
      if (!key || inv.remindersSent?.includes(key)) continue;
      const claim = await this.invoices.updateOne({ _id: inv._id, remindersSent: { $ne: key } }, { $addToSet: { remindersSent: key }, $push: { events: this.ev('reminder', null, key) } });
      if (!claim.modifiedCount) continue;
      const when = key === 'before3' ? `is due on ${fmtDate(inv.dueDate)}` : key === 'due' ? `was due on ${fmtDate(inv.dueDate)}` : `is overdue (it was due on ${fmtDate(inv.dueDate)})`;
      const ok = await this.mail(inv, key === 'before3' ? `Reminder: invoice ${inv.number} is due soon` : `Invoice ${inv.number} is overdue`, 'Payment reminder',
        `<p>Hi ${esc(inv.client.name)},</p><p>Invoice ${esc(inv.number)} for <b>${esc(formatMoney(inv.total, inv.currency))}</b> ${esc(when)}.</p><p>If you have already paid, thank you, and please ignore this email.</p>`, { cta: 'View and pay invoice' });
      if (ok) sent++;
    }
    return { sent };
  }
}
