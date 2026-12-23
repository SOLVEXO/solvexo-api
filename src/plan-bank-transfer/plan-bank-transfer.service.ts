/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ModuleRef } from '@nestjs/core';
import { Cron } from '@nestjs/schedule';
import { Model, Types } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { UploadService } from '../upload/upload.service';
import { EmailService } from '../otp/services/email.service';
import { AdminConfigService } from '../admin-config/admin-config.service';
import { SellerPlatformSubscriptionsService } from '../platform-plans/seller-platform-subscriptions.service';
import { ReceiptReader, RECEIPT_MIME } from './receipt-reader';
import { checkReceipt, normTxn, paymentReference, ReceiptReading } from './receipt-check.util';
import {
  PlanBankPayment, PlanBankPaymentDocument, PlanBankReminder, PlanBankTransferSettings, PlanBankTransferSettingsDocument,
} from './plan-bank-transfer.schemas';

const DAY = 86_400_000;
const MAX_RECEIPT_BYTES = 8 * 1024 * 1024;
const OPEN: any[] = ['awaiting_receipt', 'provisional', 'in_review'];
/** Payments that count as paid (or about to be): they use up intro months. */
const COUNTED: any[] = ['approved', 'provisional', 'in_review'];
const PLAN_FIELDS = 'name monthlyPriceUSD introOfferEnabled introPriceUSD introDurationCycles';

export interface IntroQuote { month: number; of: number; amountPKR: number; amountUSD: number; fullPKR: number; fullUSD: number }

export interface SettingsInput {
  enabled?: boolean; accountTitle?: string; bankName?: string; iban?: string; accountNumber?: string;
  qrImageUrl?: string | null; pricesPKR?: Record<string, number>; provisionalDays?: number;
}

/**
 * Paying the Solvexo plan by bank transfer (Pakistan stores): the seller gets an amount and a reference, transfers (QR or
 * account details), uploads the receipt. A receipt that passes the checks opens the plan at once for a few days; finance
 * confirms against the bank statement (a month of plan + a paid invoice) or rejects (the plan goes back to how it was).
 */
@Injectable()
export class PlanBankTransferService {
  private readonly log = new Logger(PlanBankTransferService.name);

  constructor(
    @InjectModel(PlanBankTransferSettings.name) private readonly settingsModel: Model<PlanBankTransferSettingsDocument>,
    @InjectModel(PlanBankPayment.name) private readonly payments: Model<PlanBankPaymentDocument>,
    @InjectModel(PlanBankReminder.name) private readonly reminders: Model<any>,
    private readonly db: DatabaseService,
    private readonly reader: ReceiptReader,
    private readonly moduleRef: ModuleRef,
  ) {}

  private svc<T>(type: new (...args: any[]) => T): T { return this.moduleRef.get(type, { strict: false }); }
  private get subs() { return this.svc(SellerPlatformSubscriptionsService); }

  private async ownSettings() {
    return (await this.settingsModel.findOne({ key: 'default' }).lean()) ?? ({ key: 'default', enabled: false, accountTitle: '', bankName: '', iban: '', accountNumber: '', qrImageUrl: null, pricesPKR: {}, provisionalDays: 3 } as any);
  }

  /**
   * The settings in use. Blank account fields fall back to the company account Super Admin already keeps for fee bills
   * (Payment settings → manual payment), so finance keeps one copy of Solvexo's bank details.
   */
  private async settings() {
    const own: any = await this.ownSettings();
    if (own.accountTitle && (own.iban || own.accountNumber)) return { ...own, accountFrom: 'own' };
    const c: any = await (async () => { try { return await this.svc(AdminConfigService)?.getManualPaymentConfig(); } catch { return null; } })();
    if (!c?.accountTitle || !(c.iban || c.accountNumber)) return { ...own, accountFrom: 'own' };
    return { ...own, accountTitle: c.accountTitle, bankName: c.bankName ?? '', iban: String(c.iban ?? '').replace(/\s+/g, '').toUpperCase(), accountNumber: c.accountNumber ?? '', accountFrom: 'company' };
  }

  /**
   * Pakistan stores. A store with no country saved counts as Pakistan, as everywhere else on the platform (verification,
   * tax, the Clients filter), unless it is priced in another currency.
   */
  private isPakistan(store: any) {
    const c = String(store?.country ?? '').trim().toUpperCase();
    if (c) return c === 'PK';
    const currency = String(store?.baseCurrency ?? '').trim().toUpperCase();
    return !currency || currency === 'PKR';
  }

  private async ownedStore(storeId: string, sellerId: string) {
    if (!Types.ObjectId.isValid(storeId)) throw new NotFoundException('Store not found');
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('sellerId name country baseCurrency').lean();
    if (!store) throw new NotFoundException('Store not found');
    if (String(store.sellerId) !== String(sellerId)) throw new ForbiddenException('Not your store');
    return store;
  }

  private sellerView(p: any) {
    if (!p) return null;
    return {
      _id: String(p._id), platformPlanId: p.platformPlanId, planName: p.planName, amountPKR: p.amountPKR, intro: p.intro ? { month: p.intro.month, of: p.intro.of, fullPKR: p.intro.fullPKR } : null, reference: p.reference,
      status: p.status, problems: (p.problems ?? []).filter((x: any) => x.blocking).map((x: any) => x.message),
      provisionalUntil: p.provisionalUntil, paidUpTo: p.paidUpTo, rejectReason: p.rejectReason, submittedAt: p.submittedAt, createdAt: p.createdAt,
    };
  }

  // ── Intro offer ────────────────────────────────────────────────────────────

  /**
   * Where the store stands on intro offers, the same rule as a card subscription: a store that never paid for a plan gets
   * the plan's intro price for its first months. Paying by card, or a bank payment at the full price, ends it.
   */
  private async introState(storeId: string) {
    const invoices: any = this.db.repositories.platformPlanInvoiceModel;
    const paidByCard = invoices ? !!(await invoices.exists({ storeId, status: 'paid', paymentMethodType: { $ne: 'bank_transfer' }, amountUSD: { $gt: 0 } })) : false;
    const paid: any[] = await this.payments.find({ storeId, status: { $in: COUNTED } }).select('intro').lean();
    return { used: paid.length, ended: paidByCard || paid.some((p) => !p.intro) };
  }

  /** The intro price for the next payment on this plan, or null when the full price applies. PKR scales with the USD intro. */
  private introQuote(plan: any, fullPKR: number, state: { used: number; ended: boolean }): IntroQuote | null {
    const fullUSD = Number(plan?.monthlyPriceUSD ?? 0), introUSD = plan?.introPriceUSD, of = Math.trunc(Number(plan?.introDurationCycles ?? 0));
    if (!plan?.introOfferEnabled || introUSD == null || !(of > 0) || !(fullUSD > 0) || !(introUSD >= 0 && introUSD < fullUSD)) return null;
    if (state.ended || state.used >= of) return null;
    const amountPKR = Math.max(1, Math.round((fullPKR * introUSD) / fullUSD));
    if (amountPKR >= fullPKR) return null;
    return { month: state.used + 1, of, amountPKR, amountUSD: Number(introUSD), fullPKR, fullUSD };
  }

  // ── Seller ─────────────────────────────────────────────────────────────────

  /**
   * Public (pricing page): the fixed PKR monthly price of each plan, the exact amount a Pakistan store pays by bank
   * transfer. Amounts only, never the bank account; empty while bank transfer is switched off.
   */
  async publicPrices() {
    const s = await this.ownSettings();
    const pricesPKR: Record<string, number> = {};
    if (s.enabled) {
      for (const [id, v] of Object.entries(s.pricesPKR ?? {})) {
        const n = Number(v);
        if (Types.ObjectId.isValid(id) && Number.isFinite(n) && n > 0) pricesPKR[id] = n;
      }
    }
    return { pricesPKR };
  }

  /** What the billing screen needs: whether bank transfer is offered, the account and QR, the PKR price per plan, open + past payments. */
  async sellerOverview(storeId: string, sellerId: string) {
    const store = await this.ownedStore(storeId, sellerId);
    const s = await this.settings();
    const available = !!s.enabled && this.isPakistan(store) && !!s.accountTitle && (!!s.iban || !!s.accountNumber);
    if (!available) return { available: false };
    const plans: any[] = await this.db.repositories.platformPlanModel.find({ _id: { $in: Object.keys(s.pricesPKR ?? {}).filter((id) => Types.ObjectId.isValid(id)) }, status: 'active', isDelete: { $ne: true } }).select(PLAN_FIELDS).lean();
    const rows: any[] = await this.payments.find({ storeId }).sort({ createdAt: -1 }).limit(12).lean();
    const state = await this.introState(storeId);
    return {
      available: true,
      account: { accountTitle: s.accountTitle, bankName: s.bankName, iban: s.iban, accountNumber: s.accountNumber, qrImageUrl: s.qrImageUrl },
      plans: plans
        .map((p) => {
          const monthlyPKR = Number(s.pricesPKR[String(p._id)] ?? 0);
          const q = monthlyPKR > 0 ? this.introQuote(p, monthlyPKR, state) : null;
          return { platformPlanId: String(p._id), name: p.name, monthlyPKR, intro: q ? { amountPKR: q.amountPKR, month: q.month, of: q.of } : null };
        })
        .filter((p) => p.monthlyPKR > 0),
      provisionalDays: s.provisionalDays ?? 3,
      open: this.sellerView(rows.find((r) => OPEN.includes(r.status))),
      history: rows.filter((r) => !OPEN.includes(r.status)).map((r) => this.sellerView(r)),
    };
  }

  /** Starts (or returns the open) payment for a plan: the exact amount and the reference to type in the transfer note. */
  async requestPayment(storeId: string, sellerId: string, platformPlanId: string) {
    const store = await this.ownedStore(storeId, sellerId);
    const s = await this.settings();
    if (!s.enabled || !this.isPakistan(store)) throw new BadRequestException('Bank transfer is not available for this store.');
    const pkr = Number(s.pricesPKR?.[platformPlanId] ?? 0);
    if (!(pkr > 0)) throw new BadRequestException('This plan cannot be paid by bank transfer yet.');
    const plan: any = Types.ObjectId.isValid(platformPlanId) ? await this.db.repositories.platformPlanModel.findOne({ _id: platformPlanId, status: 'active' }).select(PLAN_FIELDS).lean() : null;
    if (!plan) throw new NotFoundException('Plan not found');
    const sub: any = await this.db.repositories.sellerPlatformSubscriptionModel.findOne({ storeId, isDelete: false }).select('status paymentProvider providerSubscriptionId').lean();
    if (sub?.paymentProvider === 'stripe' && sub?.providerSubscriptionId && sub?.status === 'active') {
      throw new BadRequestException('This store pays by card. Cancel the card subscription in Billing before switching to bank transfer.');
    }
    const open: any = await this.payments.findOne({ storeId, status: { $in: OPEN } }).lean();
    if (open && open.status !== 'awaiting_receipt') throw new BadRequestException('A receipt is already being checked. Wait for finance to confirm it.');
    const q = this.introQuote(plan, pkr, await this.introState(storeId));
    const amountPKR = q?.amountPKR ?? pkr;
    // The open request still stands if nothing about its price changed.
    if (open && open.platformPlanId === platformPlanId && open.amountPKR === amountPKR) return this.sellerView(open);
    if (open) await this.payments.updateOne({ _id: open._id }, { $set: { status: 'cancelled' } });
    const intro = q ? { month: q.month, of: q.of, fullPKR: q.fullPKR, fullUSD: q.fullUSD } : null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const p = await this.payments.create({ storeId, sellerId, platformPlanId, planName: plan.name, amountPKR, amountUSD: q?.amountUSD ?? Number(plan.monthlyPriceUSD ?? 0), intro, reference: paymentReference() });
        return this.sellerView(p.toObject());
      } catch (e: any) { if (e?.code !== 11000) throw e; } // reference taken: draw another
    }
    throw new BadRequestException('Could not create a payment reference. Try again.');
  }

  async cancelRequest(storeId: string, sellerId: string, paymentId: string) {
    await this.ownedStore(storeId, sellerId);
    const res = await this.payments.updateOne({ _id: paymentId, storeId, status: 'awaiting_receipt' }, { $set: { status: 'cancelled', txnKey: null } });
    if (!res.matchedCount) throw new BadRequestException('Only a payment still waiting for its receipt can be cancelled.');
    return { ok: true };
  }

  /**
   * The receipt: stored privately, read by the AI, checked. Passing → the plan opens for the provisional days at once and
   * the payment waits for finance; not readable → finance checks it by hand (no access yet); failing → the seller is told
   * why and can upload again.
   */
  async submitReceipt(storeId: string, sellerId: string, paymentId: string, file: Express.Multer.File | undefined, typed: { transactionId?: string; amountPKR?: string | number; paidAt?: string }) {
    await this.ownedStore(storeId, sellerId);
    if (!Types.ObjectId.isValid(paymentId)) throw new NotFoundException('Payment not found');
    const p: any = await this.payments.findOne({ _id: paymentId, storeId }).lean();
    if (!p) throw new NotFoundException('Payment not found');
    if (p.status !== 'awaiting_receipt') throw new BadRequestException('This payment already has a receipt.');
    if (!file?.buffer?.length) throw new BadRequestException('Attach the receipt (a screenshot, photo or PDF).');
    if (file.size > MAX_RECEIPT_BYTES) throw new BadRequestException('The receipt must be smaller than 8 MB.');
    if (!(RECEIPT_MIME as readonly string[]).includes(file.mimetype)) throw new BadRequestException('Upload a JPG, PNG, WebP or PDF receipt.');

    const s = await this.settings();
    const stored = await this.svc(UploadService).uploadPrivateFile(file, `private/plan-receipts/${storeId}`);
    const typedClean = {
      transactionId: typed.transactionId ? String(typed.transactionId).trim().slice(0, 80) : null,
      amountPKR: typed.amountPKR !== undefined && typed.amountPKR !== '' ? Number(typed.amountPKR) : null,
      paidAt: typed.paidAt ? String(typed.paidAt).slice(0, 40) : null,
    };
    const ai = await this.reader.read(file);
    const reading: ReceiptReading = ai
      ? { ...ai, transactionId: ai.transactionId ?? typedClean.transactionId }
      : { amountPKR: typedClean.amountPKR, transactionId: typedClean.transactionId, paidAt: typedClean.paidAt, toAccountHint: null, reference: null };
    const txnKey = normTxn(reading.transactionId) || null;
    const duplicate = !!txnKey && !!(await this.payments.exists({ txnKey, _id: { $ne: p._id } }));
    const check = checkReceipt(reading, {
      amountPKR: p.amountPKR, reference: p.reference, accountTitle: s.accountTitle,
      accountLast4: String(s.iban || s.accountNumber).replace(/\D/g, '').slice(-4), createdAt: new Date(p.createdAt), now: new Date(),
    }, { duplicate, readByAi: !!ai });
    if (ai && typedClean.transactionId && normTxn(typedClean.transactionId) !== txnKey) {
      check.problems.push({ code: 'transaction-id', message: `The transaction ID typed (${typedClean.transactionId}) differs from the receipt.`, blocking: false });
    }

    const base = { receipt: { publicId: stored.publicId, resourceType: stored.resourceType, mimeType: stored.mimeType, fileName: stored.fileName }, reading, readByAi: !!ai, typed: typedClean, problems: check.problems, submittedAt: new Date() };

    // A failing receipt that the AI did read: the seller fixes it (no access, nothing for finance yet).
    if (ai && !check.ok) {
      await this.payments.updateOne({ _id: p._id }, { $set: { ...base, txnKey: null } });
      return { ...this.sellerView({ ...p, ...base }), accepted: false };
    }
    // Duplicate transaction: never accepted, whoever read it.
    if (duplicate) {
      await this.payments.updateOne({ _id: p._id }, { $set: { ...base, txnKey: null } });
      return { ...this.sellerView({ ...p, ...base }), accepted: false };
    }
    const sub: any = await this.db.repositories.sellerPlatformSubscriptionModel.findOne({ storeId, isDelete: false }).select('status currentPeriodEnd').lean();
    const now = new Date();
    const paidAhead = sub?.status === 'active' && sub?.currentPeriodEnd && new Date(sub.currentPeriodEnd) > now ? new Date(sub.currentPeriodEnd) : null;
    const periodStart = paidAhead ?? now;

    // Could not be read: finance checks the receipt by hand, no access until then.
    if (!ai) {
      try { await this.payments.updateOne({ _id: p._id }, { $set: { ...base, status: 'in_review', txnKey, periodStart } }); }
      catch (e: any) { if (e?.code === 11000) return this.duplicateRace(p, base); throw e; }
      return { ...this.sellerView({ ...p, ...base, status: 'in_review' }), accepted: true };
    }
    // Passed: open the plan now, finance confirms.
    const until = new Date(now.getTime() + Math.max(1, s.provisionalDays ?? 3) * DAY);
    const snapshot = await this.subs.bankTransferSnapshot(storeId);
    try { await this.payments.updateOne({ _id: p._id }, { $set: { ...base, status: 'provisional', txnKey, periodStart, provisionalUntil: until, snapshot } }); }
    catch (e: any) { if (e?.code === 11000) return this.duplicateRace(p, base); throw e; }
    await this.subs.grantBankTransferProvisional(storeId, p.platformPlanId, p.amountUSD, until);
    return { ...this.sellerView({ ...p, ...base, status: 'provisional', provisionalUntil: until }), accepted: true };
  }

  private async duplicateRace(p: any, base: any) {
    const problems = [...base.problems, { code: 'duplicate', message: 'This transaction ID was already used for another payment.', blocking: true }];
    await this.payments.updateOne({ _id: p._id }, { $set: { ...base, problems, txnKey: null } });
    return { ...this.sellerView({ ...p, ...base, problems }), accepted: false };
  }

  /** Upload a new receipt after a failed check: the payment goes back to waiting for its receipt. */
  async retryReceipt(storeId: string, sellerId: string, paymentId: string) {
    await this.ownedStore(storeId, sellerId);
    const res = await this.payments.updateOne({ _id: paymentId, storeId, status: 'awaiting_receipt', receipt: { $ne: null } }, { $set: { receipt: null, reading: null, problems: [], submittedAt: null } });
    if (!res.matchedCount) throw new BadRequestException('Nothing to retry.');
    return { ok: true };
  }

  // ── Finance (Super Admin) ──────────────────────────────────────────────────

  async getSettings() {
    const s = await this.settings();
    const plans: any[] = await this.db.repositories.platformPlanModel.find({ status: 'active', isDelete: { $ne: true }, isFree: { $ne: true } }).select(PLAN_FIELDS).sort({ monthlyPriceUSD: 1 }).lean();
    const own: any = await this.ownSettings();
    const fresh = { used: 0, ended: false };
    return {
      ...own, _id: undefined, accountFrom: s.accountFrom, accountInUse: { accountTitle: s.accountTitle, bankName: s.bankName, iban: s.iban, accountNumber: s.accountNumber },
      plans: plans.map((p) => {
        const monthlyPKR = s.pricesPKR?.[String(p._id)] ?? null;
        // What a new store pays in its first months, worked out from this PKR price and the plan's intro offer.
        const q = monthlyPKR ? this.introQuote(p, Number(monthlyPKR), fresh) : null;
        return { platformPlanId: String(p._id), name: p.name, monthlyPriceUSD: p.monthlyPriceUSD ?? 0, monthlyPKR, intro: q ? { amountPKR: q.amountPKR, months: q.of } : null };
      }),
    };
  }

  async saveSettings(adminId: string, body: SettingsInput) {
    const set: Record<string, unknown> = { updatedBy: adminId };
    const str = (v: unknown, max = 120) => String(v ?? '').trim().slice(0, max);
    if (body.accountTitle !== undefined) set.accountTitle = str(body.accountTitle);
    if (body.bankName !== undefined) set.bankName = str(body.bankName);
    if (body.iban !== undefined) {
      const iban = str(body.iban, 34).replace(/\s+/g, '').toUpperCase();
      if (iban && !/^PK\d{2}[A-Z]{4}\d{16}$/.test(iban)) throw new BadRequestException('Enter a Pakistani IBAN: PK, 2 digits, 4 letters, 16 digits (24 characters).');
      set.iban = iban;
    }
    if (body.accountNumber !== undefined) set.accountNumber = str(body.accountNumber, 30);
    if (body.qrImageUrl !== undefined) {
      const url = body.qrImageUrl ? str(body.qrImageUrl, 500) : null;
      if (url && !/^https:\/\//i.test(url)) throw new BadRequestException('The QR image must be an https link.');
      set.qrImageUrl = url;
    }
    if (body.provisionalDays !== undefined) {
      const d = Math.trunc(Number(body.provisionalDays));
      if (!(d >= 1 && d <= 14)) throw new BadRequestException('Days open on a receipt must be 1 to 14.');
      set.provisionalDays = d;
    }
    if (body.pricesPKR !== undefined) {
      const prices: Record<string, number> = {};
      for (const [id, v] of Object.entries(body.pricesPKR ?? {})) {
        if (!Types.ObjectId.isValid(id) || v === null || v === undefined || (v as any) === '') continue;
        const n = Math.round(Number(v));
        if (!(n > 0 && n < 10_000_000)) throw new BadRequestException('Each PKR price must be a whole number above 0.');
        prices[id] = n;
      }
      set.pricesPKR = prices;
    }
    if (body.enabled !== undefined) set.enabled = !!body.enabled;
    const own: any = await this.ownSettings();
    const next: any = { ...own, ...set };
    // The account sellers would see after this save: these fields, or else the company account they fall back to.
    const company: any = await (async () => { try { return await this.svc(AdminConfigService)?.getManualPaymentConfig(); } catch { return null; } })();
    const effective: any = next.accountTitle && (next.iban || next.accountNumber) ? next : (company ?? {});
    if (next.enabled && (!effective.accountTitle || (!effective.iban && !effective.accountNumber) || !Object.keys(next.pricesPKR ?? {}).length)) {
      throw new BadRequestException('Add the account title, an IBAN or account number, and at least one PKR price before turning bank transfer on.');
    }
    await this.settingsModel.updateOne({ key: 'default' }, { $set: set }, { upsert: true });
    return this.getSettings();
  }

  /** The QR picture sellers scan: a public image (it only carries the account details shown beside it anyway). */
  async saveQr(adminId: string, file: Express.Multer.File | undefined) {
    if (!file?.buffer?.length) throw new BadRequestException('Attach the QR image.');
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype)) throw new BadRequestException('Upload the QR as a PNG, JPG or WebP image.');
    if (file.size > 3 * 1024 * 1024) throw new BadRequestException('The QR image must be smaller than 3 MB.');
    const up = await this.svc(UploadService).uploadFile(file, { folder: 'platform/bank-transfer-qr', maxDimension: 1200 });
    await this.settingsModel.updateOne({ key: 'default' }, { $set: { qrImageUrl: up.url, updatedBy: adminId } }, { upsert: true });
    return this.getSettings();
  }

  async list(query: { status?: string; page?: number }) {
    const filter: Record<string, unknown> = {};
    if (query.status === 'to_review') filter.status = { $in: ['provisional', 'in_review'] };
    else if (query.status) filter.status = query.status;
    const page = Math.max(1, Number(query.page) || 1);
    const [rows, total] = await Promise.all([
      this.payments.find(filter).sort({ submittedAt: -1, createdAt: -1 }).skip((page - 1) * 50).limit(50).lean(),
      this.payments.countDocuments(filter),
    ]);
    const stores: any[] = await this.db.repositories.storeModel.find({ _id: { $in: rows.map((r: any) => r.storeId).filter((id: string) => Types.ObjectId.isValid(id)) } }).select('name').lean();
    const nameOf = new Map(stores.map((s) => [String(s._id), s.name]));
    const counts = await this.payments.aggregate([{ $match: { status: { $in: ['provisional', 'in_review'] } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
    return {
      rows: rows.map((r: any) => ({ ...this.adminRow(r), storeName: nameOf.get(r.storeId) ?? null })),
      total, page,
      toReview: Object.fromEntries(counts.map((c: any) => [c._id, c.n])),
    };
  }

  private adminRow(r: any) {
    return {
      _id: String(r._id), storeId: r.storeId, planName: r.planName, amountPKR: r.amountPKR, amountUSD: r.amountUSD, intro: r.intro ?? null, reference: r.reference, status: r.status,
      reading: r.reading, readByAi: r.readByAi, typed: r.typed, problems: r.problems ?? [], submittedAt: r.submittedAt, provisionalUntil: r.provisionalUntil,
      decidedBy: r.decidedBy, decidedAt: r.decidedAt, rejectReason: r.rejectReason, paidUpTo: r.paidUpTo, createdAt: r.createdAt, hasReceipt: !!r.receipt,
    };
  }

  /** A 5-minute link to view the receipt (never logged, never stored). */
  async receiptLink(paymentId: string) {
    const p: any = Types.ObjectId.isValid(paymentId) ? await this.payments.findById(paymentId).select('receipt').lean() : null;
    if (!p?.receipt) throw new NotFoundException('No receipt');
    return { url: this.svc(UploadService).generateExpiringPrivateUrl(p.receipt.publicId, p.receipt.resourceType, 300, { inline: true }), mimeType: p.receipt.mimeType };
  }

  /** Finance found the money in the bank: a paid invoice and a month of plan. */
  async approve(paymentId: string, admin: { id: string; name: string | null }) {
    const p: any = Types.ObjectId.isValid(paymentId) ? await this.payments.findById(paymentId).lean() : null;
    if (!p) throw new NotFoundException('Payment not found');
    if (!['provisional', 'in_review'].includes(p.status)) throw new BadRequestException('Only a payment waiting for confirmation can be approved.');
    const claim = await this.payments.updateOne({ _id: p._id, status: p.status }, { $set: { status: 'approved', decidedBy: admin, decidedAt: new Date() } });
    if (!claim.modifiedCount) throw new BadRequestException('Someone else decided this payment a moment ago.');
    const sub: any = await this.db.repositories.sellerPlatformSubscriptionModel.findOne({ storeId: p.storeId, isDelete: false }).select('status currentPeriodEnd').lean();
    // Normally the month starts where the paid-up period ended (or now); a provisional window is not paid time.
    const now = new Date();
    const provisionalEnd = p.provisionalUntil ? new Date(p.provisionalUntil) : null;
    const subEnd = sub?.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : null;
    const paidAhead = subEnd && subEnd > now && !(provisionalEnd && subEnd.getTime() === provisionalEnd.getTime()) ? subEnd : null;
    // Otherwise from when the receipt came in (the seller paid then; a slow confirmation must not cost them days).
    const periodStart = paidAhead ?? (p.periodStart ? new Date(p.periodStart) : now);
    const paidAt = p.reading?.paidAt && !Number.isNaN(Date.parse(p.reading.paidAt)) ? new Date(p.reading.paidAt) : (p.submittedAt ? new Date(p.submittedAt) : now);
    try {
      const { invoice, periodEnd } = await this.subs.applyBankTransferPayment(p.storeId, {
        planId: p.platformPlanId, amountUSD: p.amountUSD, amountPKR: p.amountPKR, reference: p.reference, transactionId: p.reading?.transactionId ?? p.reference, periodStart, paidAt,
        intro: p.intro ? { month: p.intro.month, of: p.intro.of, fullUSD: p.intro.fullUSD } : null,
      });
      await this.payments.updateOne({ _id: p._id }, { $set: { invoiceId: invoice?._id ? String(invoice._id) : null, paidUpTo: periodEnd } });
    } catch (e) {
      await this.payments.updateOne({ _id: p._id }, { $set: { status: p.status, decidedBy: null, decidedAt: null } });
      throw e;
    }
    return this.adminRow(await this.payments.findById(p._id).lean());
  }

  /** Not in the bank (or wrong): the plan goes back to how it was before the receipt, and the seller is told why. */
  async reject(paymentId: string, admin: { id: string; name: string | null }, reason: string) {
    const why = String(reason ?? '').trim().slice(0, 300);
    if (why.length < 3) throw new BadRequestException('Say why the payment is rejected; the seller sees it.');
    const p: any = Types.ObjectId.isValid(paymentId) ? await this.payments.findById(paymentId).lean() : null;
    if (!p) throw new NotFoundException('Payment not found');
    if (!['provisional', 'in_review'].includes(p.status)) throw new BadRequestException('Only a payment waiting for confirmation can be rejected.');
    const claim = await this.payments.updateOne({ _id: p._id, status: p.status }, { $set: { status: 'rejected', txnKey: null, rejectReason: why, decidedBy: admin, decidedAt: new Date() } });
    if (!claim.modifiedCount) throw new BadRequestException('Someone else decided this payment a moment ago.');
    if (p.status === 'provisional') await this.subs.revertBankTransferProvisional(p.storeId, p.snapshot, why);
    void this.notifySeller(p.storeId, p.sellerId, `Your bank transfer ${p.reference} was not confirmed`, `<p>Your bank transfer for the ${esc(p.planName)} plan (reference <b>${esc(p.reference)}</b>, PKR ${p.amountPKR.toLocaleString('en-PK')}) could not be confirmed.</p><p>Reason: ${esc(why)}</p><p>Open Billing in your Solvexo dashboard to pay again or contact support.</p>`);
    return this.adminRow(await this.payments.findById(p._id).lean());
  }

  // ── Daily jobs ─────────────────────────────────────────────────────────────

  /**
   * Bank-transfer stores are never charged by the card renewal job. Once their paid (or provisional) period ends with no new
   * receipt waiting, they go past due like any unpaid renewal: the usual grace, then the existing past-due lock.
   */
  @Cron('20 * * * *')
  async expireEnded(now: Date = new Date()) {
    const subModel: any = this.db.repositories.sellerPlatformSubscriptionModel;
    const due: any[] = await subModel.find({ paymentProvider: 'bank_transfer', status: 'active', currentPeriodEnd: { $lte: now }, isDelete: false }).select('storeId currentPeriodEnd').lean();
    let moved = 0;
    for (const sub of due) {
      // A receipt finance has not decided yet keeps the store open: it paid, the wait is ours.
      if (await this.payments.exists({ storeId: sub.storeId, status: 'in_review' })) continue;
      const res = await subModel.updateOne({ _id: sub._id, status: 'active', currentPeriodEnd: { $lte: now } }, { $set: { status: 'past_due', pastDueSince: sub.currentPeriodEnd } });
      if (res.modifiedCount) moved++;
    }
    return { moved };
  }

  /** 7 and 2 days before a bank-transfer store's paid period ends: an email with the amount and how to pay. */
  @Cron('25 9 * * *')
  async sendRenewalReminders(now: Date = new Date()) {
    const s = await this.settings();
    if (!s.enabled) return { sent: 0 };
    const subModel: any = this.db.repositories.sellerPlatformSubscriptionModel;
    let sent = 0;
    for (const daysBefore of [7, 2]) {
      const from = new Date(now.getTime() + (daysBefore - 1) * DAY), to = new Date(now.getTime() + daysBefore * DAY);
      const subs: any[] = await subModel.find({ paymentProvider: 'bank_transfer', status: 'active', currentPeriodEnd: { $gt: from, $lte: to }, isDelete: false }).select('storeId sellerId platformPlanId currentPeriodEnd').lean();
      for (const sub of subs) {
        if (await this.payments.exists({ storeId: sub.storeId, status: { $in: ['provisional', 'in_review'] } })) continue;
        const periodEnd = new Date(sub.currentPeriodEnd).toISOString().slice(0, 10);
        try { await this.reminders.create({ storeId: sub.storeId, periodEnd, daysBefore }); } catch { continue; } // already sent
        const fullPKR = Number(s.pricesPKR?.[String(sub.platformPlanId)] ?? 0);
        const plan: any = await this.db.repositories.platformPlanModel.findById(sub.platformPlanId).select(PLAN_FIELDS).lean();
        // Still inside the intro months: the next month is at the intro price too.
        const pkr = fullPKR > 0 ? (this.introQuote(plan, fullPKR, await this.introState(sub.storeId))?.amountPKR ?? fullPKR) : 0;
        await this.notifySeller(sub.storeId, sub.sellerId, `Your Solvexo plan renews on ${periodEnd}`,
          `<p>Your ${esc(plan?.name ?? 'Solvexo')} plan is paid up to <b>${periodEnd}</b>.</p><p>To keep the store open, transfer${pkr ? ` <b>PKR ${Number(pkr).toLocaleString('en-PK')}</b>` : ' the plan amount'} to ${esc(s.accountTitle)} (${esc(s.bankName)}${s.iban ? `, IBAN ${esc(s.iban)}` : ''}) and upload the receipt under <b>Settings → Billing → Pay by bank transfer</b>. You will get the payment reference there.</p>`);
        sent++;
      }
    }
    return { sent };
  }

  private async notifySeller(storeId: string, sellerId: string, subject: string, html: string) {
    try {
      const seller: any = await this.db.repositories.sellerModel.findById(sellerId).select('email name').lean();
      if (!seller?.email) return;
      await this.svc(EmailService).sendMail(seller.email, subject, `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.55;color:#222">${html}</div>`);
    } catch (e: any) {
      this.log.warn(`Seller email for ${storeId} failed: ${e?.message}`);
    }
  }
}

const esc = (s: string) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c]!));
