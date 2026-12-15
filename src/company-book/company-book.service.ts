/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import { isValidObjectId, Model, Types } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { UploadService } from '../upload/upload.service';
import { assertFileSignature } from '../upload/upload-file-validation';
import { parsePhotoDataUrl } from '../sales-ops/field-visit.util';
import { balanceSheet, monthsBetween, profitAndLoss, type MovementRow } from '../accounting/statements.util';
import { trialBalance } from '../accounting/trial-balance.util';
import { finalize, swapped, type EntryDraft } from '../accounting/posting-rules.util';
import { csvCell } from '../payroll/payroll-run.util';
import { SalesPayout } from '../sales-ops/schemas/sales-payout.schema';
import { SalesPartner } from '../sales-ops/schemas/sales-partner.schema';
import { PayAdvance, PayLine, PayRun } from '../payroll/schemas/payroll.schemas';
import { BookAccountRow, BookAsset, BookEntry, BookExpense, BookSettings } from './company-book.schemas';
import {
  BOOK_ACCOUNTS, MONEY_ACCOUNTS, advanceEntry, customInvoiceEntries, assetDisposalEntry, assetPurchaseEntry, depreciationEntry, depreciationSchedule, expenseEntry,
  feeBillEntry, invoiceEntries, openingEntry, paisa, partnerPayoutEntry, payrollApprovalEntry, payrollPaymentEntry, refundEntry, transferEntry,
} from './company-book.rules';
import type { AccountDto, AssetDto, DisposeDto, ExpenseDto, JournalDto, LockDto, SetupDto, TransferDto } from './company-book.dto';

export interface BookActor { adminId: string; owner: boolean; canManage: boolean; canView: boolean }
export function bookActor(user: { userId?: string; teamAdmin?: boolean; permissions?: string[] }): BookActor {
  const perms = Array.isArray(user?.permissions) ? user.permissions : [];
  const owner = !user?.teamAdmin;
  const canManage = owner || perms.includes('books.manage');
  return { adminId: String(user?.userId ?? ''), owner, canManage, canView: canManage || perms.includes('finance.view') };
}

const PKT = 5 * 3_600_000;
const pktMonth = (d: Date | string) => new Date(new Date(d).getTime() + PKT).toISOString().slice(0, 7);
const pktDay = (d: Date | string) => new Date(new Date(d).getTime() + PKT).toISOString().slice(0, 10);
/** Start of a Pakistan-time day, as a UTC instant. */
const dayStart = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - PKT);
const nextMonthStart = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) - PKT);
};
const PAID = ['paid', 'partially_refunded', 'refunded'];
const rs = (minor: number) => (minor / 100).toFixed(2);

@Injectable()
export class CompanyBookService {
  private readonly logger = new Logger(CompanyBookService.name);
  private syncing = false;
  now = () => new Date();

  constructor(
    private readonly db: DatabaseService,
    private readonly upload: UploadService,
    @InjectModel(BookAccountRow.name) private readonly accounts: Model<any>,
    @InjectModel(BookEntry.name) private readonly entries: Model<any>,
    @InjectModel(BookSettings.name) private readonly settingsModel: Model<any>,
    @InjectModel(BookExpense.name) private readonly expenses: Model<any>,
    @InjectModel(BookAsset.name) private readonly assets: Model<any>,
    @InjectModel(SalesPayout.name) private readonly partnerPayouts: Model<any>,
    @InjectModel(SalesPartner.name) private readonly partners: Model<any>,
    @InjectModel(PayRun.name) private readonly payRuns: Model<any>,
    @InjectModel(PayLine.name) private readonly payLines: Model<any>,
    @InjectModel(PayAdvance.name) private readonly payAdvances: Model<any>,
  ) {}

  private view(a: BookActor) { if (!a.canView) throw new ForbiddenException('You need the finance or company books permission.'); }
  private manage(a: BookActor) { if (!a.canManage) throw new ForbiddenException('Only the owner or someone with the company books permission can change the books.'); }

  // ── Settings and setup ──────────────────────────────────────────────────────

  private async settingsDoc(): Promise<any> {
    return this.settingsModel.findOne({ key: 'solvexo' }).lean();
  }
  async settings(a: BookActor) {
    this.view(a);
    const s = await this.settingsDoc();
    return { success: true, data: { ready: !!s?.goLiveDate, goLiveDate: s?.goLiveDate ?? null, lockedThrough: s?.lockedThrough ?? null, lastSyncAt: s?.lastSyncAt ?? null, lastSync: s?.lastSync ?? null, currency: 'PKR', isOwner: a.owner, canManage: a.canManage } };
  }

  /** Seeds the chart, sets the go-live date and posts the opening balances. Once only. */
  async setup(a: BookActor, dto: SetupDto) {
    this.manage(a);
    const s = await this.settingsDoc();
    if (s?.goLiveDate) throw new BadRequestException('The books are already set up.');
    for (const acc of BOOK_ACCOUNTS) {
      if (!(await this.accounts.findOne({ key: acc.key }).lean())) await this.accounts.create({ ...acc, archived: false });
    }
    await this.settingsModel.updateOne({ key: 'solvexo' }, { $set: { goLiveDate: dto.goLiveDate, setupByAdminId: a.adminId, entrySeq: s?.entrySeq ?? 0 } }, { upsert: true });
    const keys = new Set(BOOK_ACCOUNTS.map((x) => x.key));
    const lines = (dto.opening ?? []).filter((l) => l.debitPKR || l.creditPKR);
    for (const l of lines) if (!keys.has(l.accountKey)) throw new BadRequestException(`Unknown account ${l.accountKey}`);
    if (lines.length) await this.post(openingEntry('opening', dayStart(dto.goLiveDate), lines.map((l) => ({ accountKey: l.accountKey, debitPKR: l.debitPKR ?? 0, creditPKR: l.creditPKR ?? 0 }))), 'opening', a.adminId);
    return this.settings(a);
  }

  async lock(a: BookActor, dto: LockDto) {
    if (!a.owner && !a.canManage) throw new ForbiddenException('Only the owner or company books can lock months.');
    const s = await this.ready();
    if (dto.lockedThrough && dto.lockedThrough >= pktMonth(this.now())) throw new BadRequestException('Only months that have ended can be locked.');
    if (s.lockedThrough && (!dto.lockedThrough || dto.lockedThrough < s.lockedThrough) && !a.owner) throw new ForbiddenException('Only the owner can reopen a locked month.');
    await this.settingsModel.updateOne({ key: 'solvexo' }, { $set: { lockedThrough: dto.lockedThrough ?? null } });
    return this.settings(a);
  }

  private async ready(): Promise<any> {
    const s = await this.settingsDoc();
    if (!s?.goLiveDate) throw new BadRequestException('Set up the company books first (go-live date and opening balances).');
    return s;
  }

  // ── Posting ─────────────────────────────────────────────────────────────────

  /**
   * Posts a balanced entry once (by its source key). Nothing is dated into a locked month: an automatic entry for a
   * locked month is dated on the first day of the next open month (keeping its own date as `originalDate`); a manual
   * one is refused.
   */
  async post(d: EntryDraft, kind: 'auto' | 'manual' | 'opening' | 'reversal', actorId = '', reversesEntryId: string | null = null) {
    const s = await this.ready();
    const draft = finalize(d);
    if (await this.entries.findOne({ sourceKey: draft.sourceKey }).lean()) return null;
    let date = draft.date, originalDate: Date | null = null;
    if (s.lockedThrough && pktMonth(date) <= s.lockedThrough) {
      if (kind !== 'auto') throw new BadRequestException(`${s.lockedThrough} and earlier months are locked. Use a date after it.`);
      originalDate = date;
      date = nextMonthStart(s.lockedThrough);
    }
    const counter: any = await this.settingsModel.findOneAndUpdate({ key: 'solvexo' }, { $inc: { entrySeq: 1 } }, { new: true }).lean();
    const seq = counter?.entrySeq ?? (s.entrySeq ?? 0) + 1;
    try {
      const doc: any = await this.entries.create({
        seq, date, kind, sourceType: draft.sourceType, sourceId: draft.sourceId, sourceKey: draft.sourceKey, reference: draft.reference, memo: draft.memo,
        lines: draft.lines, totalMinor: draft.lines.reduce((t, l) => t + l.debitMinor, 0), reversesEntryId, originalDate, actorId,
      });
      return doc;
    } catch (e: any) {
      if (e?.code === 11000) return null;
      throw e;
    }
  }

  async reverse(a: BookActor, entryId: string, reason?: string | null) {
    this.manage(a);
    const e: any = isValidObjectId(entryId) ? await this.entries.findById(entryId).lean() : null;
    if (!e) throw new NotFoundException('Entry not found.');
    if (e.reversedByEntryId || e.kind === 'reversal') throw new BadRequestException('This entry is already reversed.');
    const today = dayStart(pktDay(this.now()));
    const rev = await this.post({
      sourceType: e.sourceType, sourceId: e.sourceId, sourceKey: `reverse:${e._id}`, date: today, reference: e.reference,
      memo: `Reversal of #${e.seq}${reason ? ` — ${reason}` : ''}`, lines: swapped(e.lines),
    }, 'reversal', a.adminId, String(e._id));
    if (rev) await this.entries.updateOne({ _id: e._id }, { $set: { reversedByEntryId: String(rev._id) } });
    return { success: true, data: rev };
  }

  // ── Sync from Solvexo's own records ─────────────────────────────────────────

  @Cron(CronExpression.EVERY_HOUR)
  async scheduledSync() {
    const s = await this.settingsDoc().catch(() => null);
    if (!s?.goLiveDate) return;
    await this.sync().catch((e) => this.logger.warn(`Company book sync failed: ${(e as Error)?.message}`));
  }

  async syncNow(a: BookActor) {
    this.manage(a);
    return { success: true, data: await this.sync() };
  }

  private async rateAt(date: Date): Promise<number | null> {
    const m = this.db.repositories.exchangeRateModel;
    const before: any = await m.findOne({ currency: 'PKR', isRejected: false, effectiveFrom: { $lte: date } }).sort({ effectiveFrom: -1 }).lean();
    if (before?.ratePerUSD) return before.ratePerUSD;
    const after: any = await m.findOne({ currency: 'PKR', isRejected: false }).sort({ effectiveFrom: 1 }).lean();
    return after?.ratePerUSD ?? null;
  }

  /** Posts everything new since go-live. Safe to run any time: each record posts once. */
  async sync() {
    if (this.syncing) return { skipped: 'A sync is already running.' };
    this.syncing = true;
    const counts: Record<string, number> = {};
    const notes: string[] = [];
    const bump = (k: string, got: unknown) => { if (got) counts[k] = (counts[k] ?? 0) + 1; };
    try {
      const s = await this.ready();
      const since = dayStart(s.goLiveDate);
      const repos = this.db.repositories;
      const storeName = await this.storeNames();

      // Plan invoices (billed + paid) and refunds.
      const invoices: any[] = await repos.platformPlanInvoiceModel.find({ status: { $in: PAID }, paidAt: { $gte: since }, isDelete: { $ne: true } }).lean();
      for (const inv of invoices) {
        const rate = await this.rateAt(new Date(inv.paidAt));
        if (!rate) { notes.push('Add a PKR exchange rate in FX Settings: USD payments cannot be converted.'); break; }
        const name = await storeName(inv.storeId);
        for (const d of invoiceEntries({ ...inv, _id: String(inv._id) }, rate, name)) bump('subscriptionPayments', await this.post(d, 'auto'));
        if ((inv.refundedAmountUSD ?? 0) > 0) {
          const done: any[] = await this.entries.find({ sourceType: 'plan_refund', sourceId: String(inv._id), kind: 'auto' }).lean();
          const already = done.reduce((t, e) => t + (e.totalMinor ?? 0), 0);
          const r = refundEntry({ ...inv, _id: String(inv._id) }, rate, already, name, new Date(inv.refundedAt ?? inv.paidAt));
          if (r) bump('refunds', await this.post(r, 'auto'));
        }
      }

      // Custom (services) invoices, paid. Read straight from their collection so this module needs no import of it.
      const custom: any[] = await this.entries.db.collection('custom_invoices').find({ status: 'paid', paidAt: { $gte: since } }).toArray();
      for (const inv of custom) {
        const rate = inv.currency === 'USD' ? await this.rateAt(new Date(inv.paidAt)) : null;
        if (inv.currency === 'USD' && !rate) { notes.push('Add a PKR exchange rate in FX Settings: USD payments cannot be converted.'); continue; }
        for (const d of customInvoiceEntries({ ...inv, _id: String(inv._id) }, rate)) bump('serviceInvoices', await this.post(d, 'auto'));
      }

      // Transaction fee bills.
      const bills: any[] = await repos.transactionFeeBillModel.find({ status: 'paid', paidAt: { $gte: since } }).lean();
      for (const b of bills) {
        const rate = await this.rateAt(new Date(b.paidAt));
        if (!rate) continue;
        bump('feeBills', await this.post(feeBillEntry({ ...b, _id: String(b._id) }, rate, await storeName(b.storeId)), 'auto'));
      }

      // Partner payouts.
      const payouts: any[] = await this.partnerPayouts.find({ paidAt: { $gte: since } }).lean();
      if (payouts.length) {
        const ps: any[] = await this.partners.find({ _id: { $in: [...new Set(payouts.map((p) => p.partnerId).filter(isValidObjectId))] } }).select('name').lean();
        const pn = new Map(ps.map((p) => [String(p._id), p.name]));
        for (const p of payouts) bump('partnerPayouts', await this.post(partnerPayoutEntry({ ...p, _id: String(p._id) }, pn.get(String(p.partnerId)) ?? 'Partner'), 'auto'));
      }

      // Payroll: approved months, then each person paid.
      const runs: any[] = await this.payRuns.find({ status: { $in: ['approved', 'paid'] }, approvedAt: { $gte: since } }).lean();
      for (const r of runs) {
        const lines: any[] = await this.payLines.find({ runId: String(r._id) }).lean();
        if (!lines.length) continue;
        bump('payroll', await this.post(payrollApprovalEntry({ ...r, _id: String(r._id) }, lines.map((l) => ({ ...l, _id: String(l._id) }))), 'auto'));
        for (const l of lines.filter((x) => x.status === 'paid' && x.netPKR > 0)) bump('salaryPayments', await this.post(payrollPaymentEntry({ ...l, _id: String(l._id) }), 'auto'));
      }

      // Staff advances and loans.
      const advances: any[] = await this.payAdvances.find({ givenOn: { $gte: s.goLiveDate } }).lean();
      if (advances.length) {
        const names = await this.adminNames(advances.map((x) => x.adminId));
        for (const x of advances) bump('advances', await this.post(advanceEntry({ ...x, _id: String(x._id) }, names.get(x.adminId) ?? 'Staff'), 'auto'));
      }

      // Depreciation for every month that has ended.
      const current = pktMonth(this.now());
      const goLiveMonth = s.goLiveDate.slice(0, 7);
      const assets: any[] = await this.assets.find({}).lean();
      for (const asset of assets) {
        const stop = asset.disposedOn ? asset.disposedOn.slice(0, 7) : null;
        for (const d of depreciationSchedule({ ...asset, _id: String(asset._id) })) {
          if (d.month >= current || d.month < goLiveMonth || (stop && d.month >= stop)) continue;
          bump('depreciation', await this.post(depreciationEntry({ ...asset, _id: String(asset._id) }, d.month, d.amount), 'auto'));
        }
      }
    } finally {
      this.syncing = false;
    }
    const summary = { at: this.now(), posted: counts, notes: [...new Set(notes)] };
    await this.settingsModel.updateOne({ key: 'solvexo' }, { $set: { lastSyncAt: summary.at, lastSync: summary } });
    return summary;
  }

  private async storeNames() {
    const cache = new Map<string, string>();
    return async (id: string) => {
      if (cache.has(id)) return cache.get(id)!;
      if (id.startsWith('client:')) {
        // An outside client billed by a custom invoice.
        const cid = id.slice(7);
        const c: any = isValidObjectId(cid) ? await this.entries.db.collection('custom_invoice_clients').findOne({ _id: new Types.ObjectId(cid) }, { projection: { name: 1, company: 1 } }) : null;
        cache.set(id, c ? (c.company || c.name) : 'Client');
        return cache.get(id)!;
      }
      const st: any = isValidObjectId(id) ? await this.db.repositories.storeModel.findById(id).select('name').lean() : null;
      cache.set(id, st?.name ?? 'Store');
      return cache.get(id)!;
    };
  }
  private async adminNames(ids: string[]) {
    const rows: any[] = await this.db.repositories.adminModel.find({ _id: { $in: [...new Set(ids)].filter((x) => isValidObjectId(x)) } }).select('name email').lean();
    return new Map(rows.map((r) => [String(r._id), r.name ?? r.email]));
  }

  // ── Accounts ────────────────────────────────────────────────────────────────

  private async chart(includeArchived = true): Promise<any[]> {
    return this.accounts.find(includeArchived ? {} : { archived: { $ne: true } }).sort({ code: 1 }).lean();
  }
  async listAccounts(a: BookActor) {
    this.view(a);
    return { success: true, data: await this.chart() };
  }
  async addAccount(a: BookActor, dto: AccountDto) {
    this.manage(a);
    await this.ready();
    const key = `custom_${dto.code}`;
    if (await this.accounts.findOne({ $or: [{ code: dto.code }, { key }] }).lean()) throw new BadRequestException('That account code is already used.');
    const doc: any = await this.accounts.create({ key, code: dto.code, name: dto.name.trim(), type: dto.type, group: dto.group?.trim() || '', system: false, archived: false });
    return { success: true, data: doc.toObject ? doc.toObject() : doc };
  }
  async editAccount(a: BookActor, key: string, dto: { name?: string; archived?: boolean }) {
    this.manage(a);
    const acc: any = await this.accounts.findOne({ key }).lean();
    if (!acc) throw new NotFoundException('Account not found.');
    if (dto.archived && acc.system && MONEY_ACCOUNTS.includes(key as any)) throw new BadRequestException('This account is used by automatic postings and cannot be archived.');
    const set: any = {};
    if (dto.name?.trim()) set.name = dto.name.trim();
    if (dto.archived !== undefined) set.archived = dto.archived;
    await this.accounts.updateOne({ key }, { $set: set });
    return { success: true };
  }

  // ── Entries made by finance ─────────────────────────────────────────────────

  private async assertAccounts(keys: string[], allowed?: string[]) {
    const known = new Map((await this.chart(false)).map((x) => [x.key, x]));
    for (const k of keys) {
      if (!known.has(k)) throw new BadRequestException(`Unknown or archived account: ${k}`);
      if (allowed && !allowed.includes(known.get(k).type)) throw new BadRequestException(`${known.get(k).name} cannot be used here.`);
    }
  }

  async manualEntry(a: BookActor, dto: JournalDto) {
    this.manage(a);
    await this.assertAccounts(dto.lines.map((l) => l.accountKey));
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const e = await this.post({
      sourceType: 'manual', sourceId: id, sourceKey: `manual:${id}`, date: dayStart(dto.date), reference: dto.reference?.trim() || 'Journal', memo: dto.memo?.trim() || '',
      lines: dto.lines.map((l) => ({ accountKey: l.accountKey, debitMinor: paisa(l.debitPKR ?? 0), creditMinor: paisa(l.creditPKR ?? 0), memo: l.memo?.trim() || '' })),
    }, 'manual', a.adminId);
    return { success: true, data: e };
  }

  async addExpense(a: BookActor, dto: ExpenseDto) {
    this.manage(a);
    await this.assertAccounts([dto.accountKey], ['expense', 'asset']);
    if (!(MONEY_ACCOUNTS as readonly string[]).includes(dto.paidFrom)) throw new BadRequestException('Choose where it was paid from.');
    const receiptUrl = await this.storeReceipt(dto.receipt);
    const doc: any = await this.expenses.create({ date: dto.date, accountKey: dto.accountKey, amountPKR: dto.amountPKR, paidFrom: dto.paidFrom, vendor: dto.vendor?.trim() || null, note: dto.note?.trim() || null, receiptUrl, createdByAdminId: a.adminId, voided: false });
    try {
      const e: any = await this.post(expenseEntry({ ...doc.toObject?.() ?? doc, _id: String(doc._id) }), 'manual', a.adminId);
      await this.expenses.updateOne({ _id: doc._id }, { $set: { entryId: e ? String(e._id) : null } });
    } catch (err) {
      await this.expenses.deleteOne({ _id: doc._id });
      throw err;
    }
    return { success: true, data: { ...(doc.toObject?.() ?? doc), _id: String(doc._id) } };
  }
  async voidExpense(a: BookActor, id: string, reason?: string | null) {
    this.manage(a);
    const x: any = isValidObjectId(id) ? await this.expenses.findById(id).lean() : null;
    if (!x) throw new NotFoundException('Expense not found.');
    if (x.voided) throw new BadRequestException('Already voided.');
    if (x.entryId) await this.reverse(a, x.entryId, reason || 'Expense voided');
    await this.expenses.updateOne({ _id: x._id }, { $set: { voided: true } });
    return { success: true };
  }
  async listExpenses(a: BookActor, month?: string) {
    this.view(a);
    const f: any = {};
    if (month && /^\d{4}-\d{2}$/.test(month)) f.date = { $gte: `${month}-01`, $lte: `${month}-31` };
    const rows: any[] = await this.expenses.find(f).sort({ date: -1 }).limit(500).lean();
    return { success: true, data: rows.map((r) => ({ ...r, _id: String(r._id) })) };
  }
  private async storeReceipt(dataUrl?: string | null): Promise<string | null> {
    if (!dataUrl) return null;
    const parsed = parsePhotoDataUrl(dataUrl);
    if (!parsed) throw new BadRequestException('The bill must be a JPEG, PNG or WebP photo.');
    if (parsed.buffer.length > 1024 * 1024) throw new BadRequestException('The bill photo is too large (keep it under 1 MB).');
    const file = { originalname: `bill.${parsed.ext}`, mimetype: parsed.mimetype, buffer: parsed.buffer, size: parsed.buffer.length } as Express.Multer.File;
    assertFileSignature(file);
    return (await this.upload.uploadFile(file, { folder: 'books/bills', maxDimension: 1800 })).url;
  }

  async transfer(a: BookActor, dto: TransferDto) {
    this.manage(a);
    if (dto.from === dto.to) throw new BadRequestException('Choose two different accounts.');
    await this.assertAccounts([dto.from, dto.to], ['asset', 'liability']);
    if ((dto.feePKR ?? 0) > dto.amountPKR) throw new BadRequestException('The charge is more than the amount.');
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    return { success: true, data: await this.post(transferEntry({ ...dto, _id: id }), 'manual', a.adminId) };
  }

  async addAsset(a: BookActor, dto: AssetDto) {
    this.manage(a);
    if (!(MONEY_ACCOUNTS as readonly string[]).includes(dto.paidFrom)) throw new BadRequestException('Choose where it was paid from.');
    if ((dto.salvagePKR ?? 0) >= dto.costPKR) throw new BadRequestException('The value at the end must be less than the cost.');
    const doc: any = await this.assets.create({ ...dto, salvagePKR: dto.salvagePKR ?? 0, name: dto.name.trim(), createdByAdminId: a.adminId, disposedOn: null, disposalProceedsPKR: null });
    try {
      await this.post(assetPurchaseEntry({ ...(doc.toObject?.() ?? doc), _id: String(doc._id) }), 'manual', a.adminId);
    } catch (err) {
      await this.assets.deleteOne({ _id: doc._id });
      throw err;
    }
    return { success: true, data: { ...(doc.toObject?.() ?? doc), _id: String(doc._id) } };
  }
  async disposeAsset(a: BookActor, id: string, dto: DisposeDto) {
    this.manage(a);
    const x: any = isValidObjectId(id) ? await this.assets.findById(id).lean() : null;
    if (!x) throw new NotFoundException('Asset not found.');
    if (x.disposedOn) throw new BadRequestException('Already disposed of.');
    if (dto.date < x.purchaseDate) throw new BadRequestException('That is before it was bought.');
    await this.sync();
    const dep: any[] = await this.entries.find({ sourceType: 'depreciation', sourceId: String(x._id) }).lean();
    const depreciated = dep.reduce((t, e) => t + (e.totalMinor ?? 0), 0);
    const asset = { ...x, _id: String(x._id), disposedOn: dto.date, disposalProceedsPKR: dto.proceedsPKR ?? 0 };
    await this.post(assetDisposalEntry(asset, depreciated, dto.into ?? 'bank'), 'manual', a.adminId);
    await this.assets.updateOne({ _id: x._id }, { $set: { disposedOn: dto.date, disposalProceedsPKR: dto.proceedsPKR ?? 0 } });
    return { success: true };
  }
  async listAssets(a: BookActor) {
    this.view(a);
    const rows: any[] = await this.assets.find({}).sort({ purchaseDate: -1 }).lean();
    const dep: any[] = await this.entries.find({ sourceType: 'depreciation' }).select('sourceId totalMinor').lean();
    const byAsset = new Map<string, number>();
    for (const e of dep) byAsset.set(e.sourceId, (byAsset.get(e.sourceId) ?? 0) + (e.totalMinor ?? 0));
    return {
      success: true,
      data: rows.map((r) => {
        const depreciatedPKR = (byAsset.get(String(r._id)) ?? 0) / 100;
        const monthly = depreciationSchedule({ ...r, _id: String(r._id) })[0]?.amount ?? 0;
        return { ...r, _id: String(r._id), depreciatedPKR, bookValuePKR: r.disposedOn ? 0 : r.costPKR - depreciatedPKR, monthlyDepreciationPKR: monthly / 100 };
      }),
    };
  }

  // ── Reports ─────────────────────────────────────────────────────────────────

  private async linesBetween(from?: Date | null, to?: Date | null): Promise<{ date: Date; seq: number; sourceType: string; reference: string; memo: string; _id: string; lines: any[] }[]> {
    const f: any = {};
    if (from || to) f.date = { ...(from ? { $gte: from } : {}), ...(to ? { $lt: to } : {}) };
    return this.entries.find(f).select('date seq sourceType reference memo lines').sort({ date: 1, seq: 1 }).lean();
  }
  private sumsOf(entries: { lines: any[] }[]) {
    const m = new Map<string, { accountKey: string; debitMinor: number; creditMinor: number }>();
    for (const e of entries) for (const l of e.lines) {
      const s = m.get(l.accountKey) ?? { accountKey: l.accountKey, debitMinor: 0, creditMinor: 0 };
      s.debitMinor += l.debitMinor; s.creditMinor += l.creditMinor;
      m.set(l.accountKey, s);
    }
    return [...m.values()];
  }
  private endOfDay(day?: string) { return day ? new Date(dayStart(day).getTime() + 86_400_000) : null; }

  async trialBalanceReport(a: BookActor, asOf?: string) {
    this.view(a);
    const all = await this.linesBetween(null, this.endOfDay(asOf));
    return { success: true, data: { asOf: asOf ?? pktDay(this.now()), ...trialBalance(await this.chart(), this.sumsOf(all)) } };
  }

  async pnl(a: BookActor, from: string, to: string) {
    this.view(a);
    const s = await this.ready();
    const start = from && from >= s.goLiveDate ? from : s.goLiveDate;
    const end = to || pktDay(this.now());
    const entries = await this.linesBetween(dayStart(start), this.endOfDay(end));
    const rows: MovementRow[] = [];
    for (const e of entries) for (const l of e.lines) rows.push({ accountKey: l.accountKey, bucket: pktMonth(e.date), debitMinor: l.debitMinor, creditMinor: l.creditMinor });
    const months = monthsBetween(start, end);
    return { success: true, data: { from: start, to: end, ...profitAndLoss(await this.chart(), rows, months) } };
  }

  async balanceSheetReport(a: BookActor, asOf?: string) {
    this.view(a);
    const all = await this.linesBetween(null, this.endOfDay(asOf));
    return { success: true, data: { asOf: asOf ?? pktDay(this.now()), ...balanceSheet(await this.chart(), this.sumsOf(all)) } };
  }

  /** One account's movements with a running balance (general ledger). */
  async ledger(a: BookActor, accountKey: string, from?: string, to?: string) {
    this.view(a);
    const acc: any = await this.accounts.findOne({ key: accountKey }).lean();
    if (!acc) throw new NotFoundException('Account not found.');
    const debitNormal = acc.type === 'asset' || acc.type === 'expense';
    const sign = (d: number, c: number) => (debitNormal ? d - c : c - d);
    const before = from ? await this.linesBetween(null, dayStart(from)) : [];
    let balance = before.reduce((t, e) => t + e.lines.filter((l) => l.accountKey === accountKey).reduce((s, l) => s + sign(l.debitMinor, l.creditMinor), 0), 0);
    const opening = balance;
    const entries = await this.linesBetween(from ? dayStart(from) : null, this.endOfDay(to));
    const rows: any[] = [];
    for (const e of entries) for (const l of e.lines.filter((x) => x.accountKey === accountKey)) {
      balance += sign(l.debitMinor, l.creditMinor);
      rows.push({ entryId: String(e._id), seq: e.seq, date: e.date, reference: e.reference, memo: l.memo || e.memo, sourceType: e.sourceType, partyId: l.partyId ?? null, debitMinor: l.debitMinor, creditMinor: l.creditMinor, balanceMinor: balance });
    }
    return { success: true, data: { account: acc, openingMinor: opening, closingMinor: balance, rows } };
  }

  async journal(a: BookActor, q: { from?: string; to?: string; sourceType?: string; page?: number }) {
    this.view(a);
    const f: any = {};
    if (q.from || q.to) f.date = { ...(q.from ? { $gte: dayStart(q.from) } : {}), ...(q.to ? { $lt: this.endOfDay(q.to) } : {}) };
    if (q.sourceType) f.sourceType = q.sourceType;
    const page = Math.max(1, Number(q.page) || 1);
    const [rows, total] = await Promise.all([
      this.entries.find(f).sort({ date: -1, seq: -1 }).skip((page - 1) * 50).limit(50).lean(),
      this.entries.countDocuments(f),
    ]);
    return { success: true, data: { rows: (rows as any[]).map((r) => ({ ...r, _id: String(r._id) })), total, page } };
  }

  /** What each subscriber was billed, paid and owes (receivables by store). */
  async customers(a: BookActor) {
    this.view(a);
    const entries = await this.linesBetween();
    const by = new Map<string, { billedMinor: number; paidMinor: number; refundedMinor: number }>();
    for (const e of entries) for (const l of e.lines) {
      if (!l.partyId) continue;
      if (l.accountKey !== 'receivables' && l.accountKey !== 'refunds') continue;
      const r = by.get(l.partyId) ?? { billedMinor: 0, paidMinor: 0, refundedMinor: 0 };
      if (l.accountKey === 'receivables') { r.billedMinor += l.debitMinor; r.paidMinor += l.creditMinor; }
      else r.refundedMinor += l.debitMinor - l.creditMinor;
      by.set(l.partyId, r);
    }
    const name = await this.storeNames();
    const rows: { storeId: string; name: string; billedMinor: number; paidMinor: number; refundedMinor: number; balanceMinor: number }[] = [];
    for (const [storeId, r] of by) rows.push({ storeId, name: await name(storeId), ...r, balanceMinor: r.billedMinor - r.paidMinor });
    rows.sort((x, y) => y.billedMinor - x.billedMinor);
    return { success: true, data: rows };
  }
  async customerLedger(a: BookActor, storeId: string) {
    this.view(a);
    const entries = (await this.linesBetween()).filter((e) => e.lines.some((l: any) => l.partyId === storeId));
    let balance = 0;
    const rows: any[] = [];
    for (const e of entries) for (const l of e.lines.filter((x: any) => x.partyId === storeId && (x.accountKey === 'receivables' || x.accountKey === 'refunds'))) {
      if (l.accountKey === 'receivables') balance += l.debitMinor - l.creditMinor;
      rows.push({ date: e.date, seq: e.seq, reference: e.reference, memo: e.memo, kind: l.accountKey === 'refunds' ? 'Refund' : l.debitMinor ? 'Billed' : 'Paid', amountMinor: l.debitMinor || l.creditMinor, balanceMinor: balance });
    }
    return { success: true, data: { storeId, name: await (await this.storeNames())(storeId), rows } };
  }

  /** Money paid out: partner commission and salaries. */
  async payouts(a: BookActor, from?: string, to?: string) {
    this.view(a);
    const f: any = { sourceType: { $in: ['partner_payout', 'payroll_payment', 'staff_advance'] } };
    if (from || to) f.date = { ...(from ? { $gte: dayStart(from) } : {}), ...(to ? { $lt: this.endOfDay(to) } : {}) };
    const rows: any[] = await this.entries.find(f).sort({ date: -1 }).limit(1000).lean();
    return {
      success: true,
      data: rows.map((e) => {
        const out = e.lines.find((l: any) => ['bank', 'cash', 'wallet'].includes(l.accountKey) && l.creditMinor);
        const wht = e.lines.find((l: any) => l.accountKey === 'wht_payable')?.creditMinor ?? 0;
        return { _id: String(e._id), date: e.date, kind: e.sourceType, memo: e.memo, reference: e.reference, paidMinor: out?.creditMinor ?? 0, from: out?.accountKey ?? null, taxWithheldMinor: wht };
      }),
    };
  }

  /** Subscribers this month: paying count, monthly recurring revenue, new and cancelled. */
  async subscribers(a: BookActor, monthWanted?: string) {
    this.view(a);
    const month = monthWanted && /^\d{4}-\d{2}$/.test(monthWanted) ? monthWanted : pktMonth(this.now());
    const start = dayStart(`${month}-01`), end = nextMonthStart(month);
    const subs: any[] = await this.db.repositories.sellerPlatformSubscriptionModel.find({ amountUSD: { $gt: 0 } }).select('status amountUSD billingInterval startedAt canceledAt').lean();
    const rate = (await this.rateAt(end)) ?? 0;
    const paying = subs.filter((x) => ['active', 'past_due'].includes(x.status) && new Date(x.startedAt) < end);
    const mrrUSD = paying.reduce((t, x) => t + (x.billingInterval === 'yearly' ? x.amountUSD / 12 : x.amountUSD), 0);
    const newCount = subs.filter((x) => new Date(x.startedAt) >= start && new Date(x.startedAt) < end).length;
    const cancelled = subs.filter((x) => x.canceledAt && new Date(x.canceledAt) >= start && new Date(x.canceledAt) < end).length;
    return { success: true, data: { month, paying: paying.length, mrrUSD: Math.round(mrrUSD * 100) / 100, mrrPKR: Math.round(mrrUSD * rate), pkrPerUSD: rate || null, new: newCount, cancelled } };
  }

  /** CSV of a report, for Excel. */
  async exportCsv(a: BookActor, report: string, q: { from?: string; to?: string; asOf?: string; account?: string }) {
    this.view(a);
    const rows: unknown[][] = [];
    const m = (x: number) => rs(x);
    if (report === 'trial-balance') {
      const tb = (await this.trialBalanceReport(a, q.asOf)).data;
      rows.push(['Code', 'Account', 'Type', 'Debit', 'Credit', 'Balance']);
      for (const r of tb.rows) rows.push([r.code, r.name, r.type, m(r.debitMinor), m(r.creditMinor), m(r.balanceMinor)]);
      rows.push(['', 'Total', '', m(tb.totals.debitMinor), m(tb.totals.creditMinor), '']);
    } else if (report === 'pnl') {
      const p = (await this.pnl(a, q.from ?? '', q.to ?? '')).data;
      rows.push(['Account', ...p.buckets, 'Total']);
      for (const s of p.sections) {
        rows.push([s.title]);
        for (const l of s.lines) rows.push([`${l.code} ${l.name}`, ...p.buckets.map((b) => m(l.values[b])), m(l.total)]);
        rows.push([`Total ${s.title.toLowerCase()}`, ...p.buckets.map((b) => m(s.values[b])), m(s.total)]);
      }
      rows.push(['Net profit', ...p.buckets.map((b) => m(p.netProfit.values[b])), m(p.netProfit.total)]);
    } else if (report === 'balance-sheet') {
      const b = (await this.balanceSheetReport(a, q.asOf)).data;
      for (const [title, list] of [['Assets', b.assets], ['Liabilities', b.liabilities], ['Equity', b.equity]] as const) {
        rows.push([title]);
        for (const l of list) rows.push([`${l.code} ${l.name}`, m(l.balanceMinor)]);
      }
      rows.push(['Profit not yet closed', m(b.currentProfitMinor)]);
      rows.push(['Total assets', m(b.totals.assetsMinor)], ['Total liabilities + equity', m(b.totals.liabilitiesMinor + b.totals.equityMinor)]);
    } else if (report === 'ledger' && q.account) {
      const l = (await this.ledger(a, q.account, q.from, q.to)).data;
      rows.push(['Date', 'Entry', 'Reference', 'Description', 'Debit', 'Credit', 'Balance']);
      rows.push(['', '', '', 'Opening balance', '', '', m(l.openingMinor)]);
      for (const r of l.rows) rows.push([pktDay(r.date), r.seq, r.reference, r.memo, m(r.debitMinor), m(r.creditMinor), m(r.balanceMinor)]);
    } else if (report === 'customers') {
      const c = (await this.customers(a)).data;
      rows.push(['Store', 'Billed', 'Paid', 'Refunded', 'Owes']);
      for (const r of c) rows.push([r.name, m(r.billedMinor), m(r.paidMinor), m(r.refundedMinor), m(r.balanceMinor)]);
    } else {
      throw new BadRequestException('Unknown report.');
    }
    return { filename: `solvexo-${report}-${pktDay(this.now())}.csv`, csv: '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') };
  }
}
