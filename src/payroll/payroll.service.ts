/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';
import { UploadService } from '../upload/upload.service';
import { assertFileSignature } from '../upload/upload-file-validation';
import { parsePhotoDataUrl } from '../sales-ops/field-visit.util';
import { currentMonth, isMonth, monthRange } from '../sales-ops/sales-reports.util';
import { SalesVisit } from '../sales-ops/schemas/sales-visit.schema';
import { SalesLead } from '../sales-ops/schemas/sales-lead.schema';
import { SalesActivity } from '../sales-ops/schemas/sales-activity.schema';
import { SalesTarget } from '../sales-ops/schemas/sales-target.schema';
import {
  ExpenseClaim,
  IncentivePlan,
  LeaveRequest,
  PayEntry,
  PayProfile,
  PayrollSettings,
  PayRun,
  PayScore,
} from './schemas/payroll.schemas';
import { DEFAULT_EOBI, DEFAULT_TAX_BANDS, bandTable, nextMonth, type TaxBand } from './payroll-run.util';
import type { ClaimDto, DecisionDto, EntryDto, LeaveDto, ListQueryDto, PayProfileDto, PayrollSettingsDto, PlanDto, ScoreDto } from './payroll.dto';
import {
  DEFAULT_LEAVE_TYPES,
  type Earnings,
  type IncentiveRule,
  type LeaveType,
  type PerfConfig,
  achievementPct,
  computeEarnings,
  defaultPerf,
  firstDay,
  lastDay,
  leaveDays,
  leaveYear,
  managerView,
  pktDay,
  roundPKR,
  ruleKey,
} from './payroll.util';

export interface PayrollSettingsView {
  leaveTypes: LeaveType[];
  weeklyOff: number[];
  leaveYearStartMonth: number;
  taxBands: TaxBand[];
  taxTable: ReturnType<typeof bandTable>;
  taxIsDefault: boolean;
  taxConfirmedAt: Date | null;
  eobiEmployeePKR: number;
  eobiEmployerPKR: number;
}

/** Who is asking. The owner (a Super Admin) and anyone with `payroll.manage` (finance) see and change everything. */
export interface PayActor {
  adminId: string;
  owner: boolean;
  finance: boolean;
}
export function payActor(user: { userId?: string; teamAdmin?: boolean; permissions?: string[] }): PayActor {
  const perms = Array.isArray(user?.permissions) ? user.permissions : [];
  const owner = !user?.teamAdmin;
  return { adminId: String(user?.userId ?? ''), owner, finance: owner || perms.includes('payroll.manage') };
}

const CONTACT_TYPES = ['call', 'whatsapp', 'meeting', 'email'];
const PAID_INVOICE = ['paid', 'partially_refunded'];
const PAYING_SUB = ['active', 'past_due'];
const RECEIPT_MAX_BYTES = 1024 * 1024;
const clean = (s?: string | null) => (typeof s === 'string' && s.trim() ? s.trim() : null);

@Injectable()
export class PayrollService {
  private readonly logger = new Logger(PayrollService.name);
  /** Overridable in tests. */
  now = () => new Date();

  constructor(
    private readonly db: DatabaseService,
    private readonly fx: ExchangeRateService,
    private readonly upload: UploadService,
    @InjectModel(PayProfile.name) private readonly profiles: Model<any>,
    @InjectModel(IncentivePlan.name) private readonly plans: Model<any>,
    @InjectModel(PayrollSettings.name) private readonly settingsModel: Model<any>,
    @InjectModel(PayEntry.name) private readonly entries: Model<any>,
    @InjectModel(PayScore.name) private readonly scores: Model<any>,
    @InjectModel(ExpenseClaim.name) private readonly claims: Model<any>,
    @InjectModel(LeaveRequest.name) private readonly leave: Model<any>,
    @InjectModel(SalesVisit.name) private readonly visits: Model<any>,
    @InjectModel(SalesLead.name) private readonly leads: Model<any>,
    @InjectModel(SalesActivity.name) private readonly activities: Model<any>,
    @InjectModel(SalesTarget.name) private readonly targets: Model<any>,
    /** Payroll runs: a month whose run has left draft takes no new counts or claims. */
    @Optional() @InjectModel(PayRun.name) private readonly runs?: Model<any>,
  ) {}

  /** True once that month's payroll has been sent for approval (or later). */
  async monthLocked(month: string): Promise<boolean> {
    if (!this.runs) return false;
    return !!(await this.runs.findOne({ month, status: { $ne: 'draft' } }).lean());
  }

  // ── Access ──────────────────────────────────────────────────────────────────

  private requireFinance(a: PayActor) {
    if (!a.finance) throw new ForbiddenException('Only the owner or finance (payroll permission) can do this.');
  }
  /** People whose profile names this actor as their manager. */
  private async managedIds(a: PayActor): Promise<Set<string>> {
    const rows: any[] = await this.profiles.find({ managerAdminId: a.adminId }).select('adminId').lean();
    return new Set(rows.map((r) => String(r.adminId)));
  }
  /** 'finance' sees everything, 'manager' sees incentives only, 'self' sees their own pay. */
  private async viewAs(a: PayActor, adminId: string): Promise<'finance' | 'self' | 'manager'> {
    if (a.finance) return 'finance';
    if (adminId === a.adminId) return 'self';
    if ((await this.managedIds(a)).has(adminId)) return 'manager';
    throw new ForbiddenException('You can only see your own pay and your team’s incentives.');
  }
  /** Approving or changing someone's items: finance or their manager, never your own (the owner excepted). */
  private async assertCanManage(a: PayActor, adminId: string) {
    if (adminId === a.adminId && !a.owner) throw new ForbiddenException('Someone else has to approve your own items.');
    if (a.finance) return;
    if (!(await this.managedIds(a)).has(adminId)) throw new ForbiddenException('You can only manage people in your team.');
  }
  /** Ids this actor may list: null = everyone. */
  private async scope(a: PayActor, adminId?: string): Promise<string[] | null> {
    if (adminId) { await this.viewAs(a, adminId); return [adminId]; }
    if (a.finance) return null;
    return [a.adminId, ...(await this.managedIds(a))];
  }

  private async admins(ids?: string[]) {
    const f: any = { isDelete: { $ne: true } };
    if (ids) f._id = { $in: ids.filter((x) => isValidObjectId(x)) };
    const rows: any[] = await this.db.repositories.adminModel.find(f).select('name email status role isSuperAdmin').lean();
    return new Map(rows.map((r) => [String(r._id), r]));
  }
  private async assertAdmin(adminId: string) {
    if (!isValidObjectId(adminId) || !(await this.admins([adminId])).has(adminId)) throw new NotFoundException('That team member was not found.');
  }

  // ── Settings ────────────────────────────────────────────────────────────────

  async settings(): Promise<PayrollSettingsView> {
    const s: any = await this.settingsModel.findOne({ key: 'default' }).lean();
    const taxBands: TaxBand[] = s?.taxBands?.length ? s.taxBands : DEFAULT_TAX_BANDS;
    return {
      leaveTypes: s?.leaveTypes?.length ? s.leaveTypes : DEFAULT_LEAVE_TYPES,
      weeklyOff: Array.isArray(s?.weeklyOff) ? s.weeklyOff : [0],
      leaveYearStartMonth: s?.leaveYearStartMonth ?? 7,
      taxBands,
      taxTable: bandTable(taxBands),
      taxIsDefault: !s?.taxBands?.length,
      taxConfirmedAt: s?.taxConfirmedAt ?? null,
      eobiEmployeePKR: s?.eobiEmployeePKR ?? DEFAULT_EOBI.employeePKR,
      eobiEmployerPKR: s?.eobiEmployerPKR ?? DEFAULT_EOBI.employerPKR,
    };
  }

  async saveSettings(a: PayActor, dto: PayrollSettingsDto) {
    this.requireFinance(a);
    const set: any = { updatedByAdminId: a.adminId };
    if (dto.leaveTypes) {
      const seen = new Set<string>();
      set.leaveTypes = dto.leaveTypes.map((t) => {
        let key = clean(t.key) ?? ruleKey(t.label);
        while (seen.has(key)) key = `${key}_2`;
        seen.add(key);
        return { key, label: t.label.trim(), daysPerYear: t.daysPerYear ?? null, paid: !!t.paid };
      });
      if (!set.leaveTypes.length) throw new BadRequestException('Keep at least one leave type.');
    }
    if (dto.weeklyOff) set.weeklyOff = [...new Set(dto.weeklyOff)].sort();
    if (dto.leaveYearStartMonth) set.leaveYearStartMonth = dto.leaveYearStartMonth;
    // A changed tax scale or EOBI amount has to be confirmed again before the next payroll goes for approval.
    const before = await this.settings();
    if (dto.taxBands) {
      const bands = [...dto.taxBands].map((b) => ({ fromPKR: roundPKR(b.fromPKR), ratePct: b.ratePct })).sort((x, y) => x.fromPKR - y.fromPKR);
      if (!bands.length || bands[0].fromPKR !== 0) throw new BadRequestException('The first tax band must start at 0.');
      if (new Set(bands.map((b) => b.fromPKR)).size !== bands.length) throw new BadRequestException('Two tax bands start at the same amount.');
      set.taxBands = bands;
      if (JSON.stringify(bands) !== JSON.stringify(before.taxBands.map((b) => ({ fromPKR: b.fromPKR, ratePct: b.ratePct })))) set.taxConfirmedAt = null;
    }
    for (const k of ['eobiEmployeePKR', 'eobiEmployerPKR'] as const) {
      if (dto[k] === undefined) continue;
      set[k] = roundPKR(dto[k]!);
      if (set[k] !== before[k]) set.taxConfirmedAt = null;
    }
    if (dto.confirmTax) { set.taxConfirmedAt = this.now(); set.taxConfirmedByAdminId = a.adminId; }
    await this.settingsModel.updateOne({ key: 'default' }, { $set: set }, { upsert: true });
    return { success: true, data: await this.settings() };
  }

  // ── Incentive plans ─────────────────────────────────────────────────────────

  async listPlans(a: PayActor) {
    if (!a.finance && !(await this.managedIds(a)).size) throw new ForbiddenException('Only finance and team managers can see incentive plans.');
    const [rows, used]: [any[], any[]] = await Promise.all([
      this.plans.find({ isDelete: false }).sort({ name: 1 }).lean(),
      this.profiles.find({ planId: { $ne: null } }).select('planId').lean(),
    ]);
    const count = new Map<string, number>();
    for (const u of used) count.set(String(u.planId), (count.get(String(u.planId)) ?? 0) + 1);
    return { success: true, data: rows.map((p) => ({ ...p, _id: String(p._id), performance: p.performance ?? defaultPerf(), people: count.get(String(p._id)) ?? 0 })) };
  }
  async savePlan(a: PayActor, id: string | null, dto: PlanDto) {
    this.requireFinance(a);
    const seen = new Set<string>();
    const rules: IncentiveRule[] = dto.rules.map((r) => {
      let key = clean(r.key) ?? ruleKey(r.label);
      while (seen.has(key)) key = `${key}_2`;
      seen.add(key);
      return {
        key,
        type: r.type as IncentiveRule['type'],
        label: r.label.trim(),
        category: r.category as IncentiveRule['category'],
        ratePKR: roundPKR(r.ratePKR),
        percent: r.type === 'onboarding' ? (r.percent ?? null) : null,
        capPKR: r.capPKR == null ? null : roundPKR(r.capPKR),
        unitLabel: r.type === 'manual' ? (clean(r.unitLabel) ?? 'units') : null,
      };
    });
    const perf: PerfConfig | null = dto.performance
      ? {
          enabled: !!dto.performance.enabled,
          basis: dto.performance.basis,
          tiers: [...dto.performance.tiers].sort((x, y) => x.fromPct - y.fromPct),
          scorePayout: [0, 1, 2, 3, 4].map((i) => dto.performance!.scorePayout[i] ?? defaultPerf().scorePayout[i]),
        }
      : null;
    const doc = { name: dto.name.trim(), description: clean(dto.description), rules, performance: perf, updatedByAdminId: a.adminId };
    if (!doc.name) throw new BadRequestException('Give the plan a name.');
    if (id) {
      if (!isValidObjectId(id)) throw new NotFoundException('Plan not found.');
      const r = await this.plans.updateOne({ _id: id, isDelete: false }, { $set: doc });
      if (!r.matchedCount) throw new NotFoundException('Plan not found.');
      return { success: true, data: { ...doc, _id: id } };
    }
    const created: any = await this.plans.create(doc);
    return { success: true, data: { ...doc, _id: String(created._id) } };
  }
  async deletePlan(a: PayActor, id: string) {
    this.requireFinance(a);
    if (!isValidObjectId(id)) throw new NotFoundException('Plan not found.');
    const inUse = await this.profiles.countDocuments({ planId: id });
    if (inUse) throw new BadRequestException(`${inUse} ${inUse === 1 ? 'person is' : 'people are'} on this plan. Move them to another plan first.`);
    await this.plans.updateOne({ _id: id }, { $set: { isDelete: true, updatedByAdminId: a.adminId } });
    return { success: true };
  }

  // ── People and pay profiles ─────────────────────────────────────────────────

  /** Finance: every team member with their pay summary. A manager: their team, without salary or bank details. */
  async staff(a: PayActor) {
    const managed = a.finance ? null : await this.managedIds(a);
    if (managed && !managed.size) throw new ForbiddenException('You have no team in payroll. Ask finance to set you as someone’s manager.');
    const admins = await this.admins(managed ? [...managed] : undefined);
    const [profiles, plans]: [any[], any[]] = await Promise.all([
      this.profiles.find(managed ? { adminId: { $in: [...managed] } } : {}).lean(),
      this.plans.find({ isDelete: false }).select('name').lean(),
    ]);
    const byId = new Map(profiles.map((p) => [String(p.adminId), p]));
    const planName = new Map(plans.map((p) => [String(p._id), p.name]));
    const managerNames = await this.admins([...new Set(profiles.map((p) => p.managerAdminId).filter(Boolean))]);
    const data = [...admins.entries()].map(([id, ad]) => {
      const p: any = byId.get(id);
      const base = {
        adminId: id,
        name: ad.name ?? ad.email,
        email: ad.email,
        adminActive: ad.status !== 'inactive' && ad.status !== 'suspended',
        hasProfile: !!p,
        active: p ? p.active !== false : false,
        designation: p?.designation ?? null,
        department: p?.department ?? null,
        employmentType: p?.employmentType ?? null,
        managerAdminId: p?.managerAdminId ?? null,
        managerName: p?.managerAdminId ? (managerNames.get(String(p.managerAdminId))?.name ?? null) : null,
        planId: p?.planId ?? null,
        planName: p?.planId ? (planName.get(String(p.planId)) ?? null) : null,
      };
      if (!a.finance) return base;
      return {
        ...base,
        basicSalaryPKR: p?.basicSalaryPKR ?? 0,
        allowancesPKR: (p?.allowances ?? []).reduce((s: number, x: any) => s + (x.amountPKR ?? 0), 0),
        bonusTargetPKR: p?.bonusTargetPKR ?? 0,
        joinDate: p?.joinDate ?? null,
      };
    });
    data.sort((x, y) => Number(y.hasProfile && y.active) - Number(x.hasProfile && x.active) || String(x.name).localeCompare(String(y.name)));
    return { success: true, data };
  }

  async getProfile(a: PayActor, adminId: string) {
    const view = await this.viewAs(a, adminId);
    await this.assertAdmin(adminId);
    const ad = (await this.admins([adminId])).get(adminId);
    const p: any = await this.profiles.findOne({ adminId }).lean();
    const plan: any = p?.planId && isValidObjectId(p.planId) ? await this.plans.findOne({ _id: p.planId }).lean() : null;
    const manager = p?.managerAdminId ? (await this.admins([p.managerAdminId])).get(String(p.managerAdminId)) : null;
    const common = {
      adminId,
      name: ad?.name ?? ad?.email,
      email: ad?.email,
      hasProfile: !!p,
      designation: p?.designation ?? null,
      department: p?.department ?? null,
      employmentType: p?.employmentType ?? 'permanent',
      active: p ? p.active !== false : true,
      managerAdminId: p?.managerAdminId ?? null,
      managerName: manager?.name ?? null,
      planId: p?.planId ?? null,
      plan: plan ? { _id: String(plan._id), name: plan.name, rules: plan.rules ?? [], performance: plan.performance ?? defaultPerf() } : null,
    };
    if (view === 'manager') return { success: true, data: common };
    return {
      success: true,
      data: {
        ...common,
        employeeCode: p?.employeeCode ?? null,
        joinDate: p?.joinDate ?? null,
        exitDate: p?.exitDate ?? null,
        basicSalaryPKR: p?.basicSalaryPKR ?? 0,
        allowances: p?.allowances ?? [],
        bonusTargetPKR: p?.bonusTargetPKR ?? 0,
        eobi: !!p?.eobi,
        payMethod: p?.payMethod ?? 'bank',
        bankName: p?.bankName ?? null,
        accountTitle: p?.accountTitle ?? null,
        accountNumber: p?.accountNumber ?? null,
        cnic: p?.cnic ?? null,
        ntn: p?.ntn ?? null,
        ...(view === 'finance' ? { notes: p?.notes ?? null, salaryHistory: p?.salaryHistory ?? [] } : {}),
      },
    };
  }

  async saveProfile(a: PayActor, adminId: string, dto: PayProfileDto) {
    this.requireFinance(a);
    await this.assertAdmin(adminId);
    const before: any = await this.profiles.findOne({ adminId }).lean();
    const set: any = { updatedByAdminId: a.adminId };
    const strings = ['employeeCode', 'designation', 'department', 'bankName', 'accountTitle', 'accountNumber', 'ntn', 'notes'] as const;
    for (const k of strings) if (dto[k] !== undefined) set[k] = clean(dto[k]);
    for (const k of ['employmentType', 'payMethod', 'joinDate', 'exitDate'] as const) if (dto[k] !== undefined) set[k] = dto[k];
    for (const k of ['active', 'eobi'] as const) if (dto[k] !== undefined) set[k] = !!dto[k];
    if (dto.cnic !== undefined) set.cnic = dto.cnic ? dto.cnic.replace(/\D/g, '').replace(/^(\d{5})(\d{7})(\d)$/, '$1-$2-$3') : null;
    if (dto.basicSalaryPKR !== undefined) set.basicSalaryPKR = roundPKR(dto.basicSalaryPKR);
    if (dto.bonusTargetPKR !== undefined) set.bonusTargetPKR = roundPKR(dto.bonusTargetPKR);
    if (dto.allowances !== undefined) {
      const seen = new Set<string>();
      set.allowances = dto.allowances.filter((x) => x.label?.trim()).map((x) => {
        let key = clean(x.key) ?? ruleKey(x.label);
        while (seen.has(key)) key = `${key}_2`;
        seen.add(key);
        return { key, label: x.label.trim(), amountPKR: roundPKR(x.amountPKR) };
      });
    }
    if (dto.managerAdminId !== undefined) {
      const m = clean(dto.managerAdminId);
      if (m === adminId) throw new BadRequestException('Someone cannot be their own manager.');
      if (m) await this.assertAdmin(m);
      set.managerAdminId = m;
    }
    if (dto.planId !== undefined) {
      const pid = clean(dto.planId);
      if (pid && (!isValidObjectId(pid) || !(await this.plans.findOne({ _id: pid, isDelete: false }).lean()))) throw new BadRequestException('That incentive plan was not found.');
      set.planId = pid;
    }
    const join = set.joinDate ?? before?.joinDate, exit = set.exitDate ?? before?.exitDate;
    if (join && exit && exit < join) throw new BadRequestException('The exit date is before the join date.');

    const total = (p: any) => (p?.allowances ?? []).reduce((s: number, x: any) => s + (x.amountPKR ?? 0), 0);
    const nextBasic = set.basicSalaryPKR ?? before?.basicSalaryPKR ?? 0;
    const nextAllow = set.allowances ? total(set) : total(before);
    const update: any = { $set: set };
    if (!before || nextBasic !== (before.basicSalaryPKR ?? 0) || nextAllow !== total(before)) {
      update.$push = { salaryHistory: { at: this.now(), byAdminId: a.adminId, basicSalaryPKR: nextBasic, allowancesPKR: nextAllow, note: clean(dto.changeNote) ?? (before ? 'Pay changed' : 'Pay profile created') } };
    }
    await this.profiles.updateOne({ adminId }, update, { upsert: true });
    return this.getProfile(a, adminId);
  }

  // ── Manual counts and scores ────────────────────────────────────────────────

  private async manualRule(adminId: string, key: string) {
    const p: any = await this.profiles.findOne({ adminId }).lean();
    const plan: any = p?.planId && isValidObjectId(p.planId) ? await this.plans.findOne({ _id: p.planId, isDelete: false }).lean() : null;
    const rule = (plan?.rules ?? []).find((r: any) => r.key === key && r.type === 'manual');
    if (!rule) throw new BadRequestException('That count is not part of this person’s incentive plan.');
    return rule;
  }
  async listEntries(a: PayActor, q: ListQueryDto) {
    const ids = await this.scope(a, q.adminId);
    const f: any = { isDelete: false };
    if (ids) f.adminId = { $in: ids };
    if (q.month) f.month = q.month;
    if (q.status) f.status = q.status;
    const rows: any[] = await this.entries.find(f).sort({ createdAt: -1 }).limit(500).lean();
    return { success: true, data: await this.withNames(rows) };
  }
  async addEntry(a: PayActor, dto: EntryDto) {
    if (!isMonth(dto.month)) throw new BadRequestException('Month must be YYYY-MM.');
    if (await this.monthLocked(dto.month)) throw new BadRequestException('Payroll for that month has already been sent for approval. Add the count to next month.');
    if (dto.month > currentMonth(this.now().getTime())) throw new BadRequestException('Counts can only be added for this month or earlier.');
    const self = dto.adminId === a.adminId && !a.owner;
    if (!self) await this.assertCanManage(a, dto.adminId);
    await this.manualRule(dto.adminId, dto.ruleKey);
    const doc: any = await this.entries.create({
      adminId: dto.adminId, month: dto.month, ruleKey: dto.ruleKey, units: dto.units, note: clean(dto.note),
      status: self ? 'pending' : 'approved', createdByAdminId: a.adminId,
      ...(self ? {} : { decidedByAdminId: a.adminId, decidedAt: this.now() }),
    });
    return { success: true, data: doc.toObject ? doc.toObject() : doc };
  }
  async decideEntry(a: PayActor, id: string, dto: DecisionDto) {
    const e: any = isValidObjectId(id) ? await this.entries.findOne({ _id: id, isDelete: false }).lean() : null;
    if (!e) throw new NotFoundException('Entry not found.');
    await this.assertCanManage(a, e.adminId);
    if (e.status !== 'pending') throw new BadRequestException('This entry was already decided.');
    await this.entries.updateOne({ _id: id }, { $set: { status: dto.status, reason: clean(dto.reason), decidedByAdminId: a.adminId, decidedAt: this.now() } });
    return { success: true };
  }
  async deleteEntry(a: PayActor, id: string) {
    const e: any = isValidObjectId(id) ? await this.entries.findOne({ _id: id, isDelete: false }).lean() : null;
    if (!e) throw new NotFoundException('Entry not found.');
    const ownPending = e.createdByAdminId === a.adminId && e.status === 'pending';
    if (!ownPending) await this.assertCanManage(a, e.adminId);
    await this.entries.updateOne({ _id: id }, { $set: { isDelete: true } });
    return { success: true };
  }
  async saveScore(a: PayActor, dto: ScoreDto) {
    await this.assertCanManage(a, dto.adminId);
    await this.scores.updateOne({ adminId: dto.adminId, month: dto.month }, { $set: { score: dto.score, note: clean(dto.note), byAdminId: a.adminId } }, { upsert: true });
    return { success: true };
  }
  async listScores(a: PayActor, month: string) {
    const ids = await this.scope(a);
    const rows: any[] = await this.scores.find({ month, ...(ids ? { adminId: { $in: ids } } : {}) }).lean();
    return { success: true, data: rows };
  }

  // ── Expense claims ──────────────────────────────────────────────────────────

  async listClaims(a: PayActor, q: ListQueryDto) {
    const ids = await this.scope(a, q.adminId);
    const f: any = { isDelete: false };
    if (ids) f.adminId = { $in: ids };
    if (q.status) f.status = q.status;
    if (q.month) f.$or = [{ payMonth: q.month }, { status: 'pending', date: { $gte: firstDay(q.month), $lte: lastDay(q.month) } }];
    const rows: any[] = await this.claims.find(f).sort({ date: -1 }).limit(500).lean();
    return { success: true, data: await this.withNames(rows) };
  }
  async addClaim(a: PayActor, dto: ClaimDto) {
    if (dto.date > pktDay(this.now())) throw new BadRequestException('A claim cannot be for a future date.');
    const receiptUrl = await this.storeReceipt(dto.receipt);
    const doc: any = await this.claims.create({
      adminId: a.adminId, date: dto.date, category: dto.category, amountPKR: roundPKR(dto.amountPKR), note: clean(dto.note), receiptUrl, status: 'pending',
    });
    return { success: true, data: doc.toObject ? doc.toObject() : doc };
  }
  async decideClaim(a: PayActor, id: string, dto: DecisionDto) {
    const c: any = isValidObjectId(id) ? await this.claims.findOne({ _id: id, isDelete: false }).lean() : null;
    if (!c) throw new NotFoundException('Claim not found.');
    await this.assertCanManage(a, c.adminId);
    if (c.status !== 'pending') throw new BadRequestException('This claim was already decided.');
    const approved = dto.status === 'approved';
    await this.claims.updateOne({ _id: id }, { $set: {
      status: dto.status, reason: clean(dto.reason), decidedByAdminId: a.adminId, decidedAt: this.now(),
      payMonth: approved ? await this.openMonth(currentMonth(this.now().getTime())) : null,
    } });
    return { success: true };
  }
  async deleteClaim(a: PayActor, id: string) {
    const c: any = isValidObjectId(id) ? await this.claims.findOne({ _id: id, isDelete: false }).lean() : null;
    if (!c) throw new NotFoundException('Claim not found.');
    if (!(c.adminId === a.adminId && c.status === 'pending')) throw new ForbiddenException('Only your own claim that is still waiting can be withdrawn.');
    await this.claims.updateOne({ _id: id }, { $set: { isDelete: true } });
    return { success: true };
  }
  private async storeReceipt(dataUrl?: string | null): Promise<string | null> {
    if (!dataUrl) return null;
    const parsed = parsePhotoDataUrl(dataUrl);
    if (!parsed) throw new BadRequestException('The receipt must be a JPEG, PNG or WebP photo.');
    if (parsed.buffer.length > RECEIPT_MAX_BYTES) throw new BadRequestException('The receipt photo is too large (keep it under 1 MB).');
    const file = { originalname: `receipt.${parsed.ext}`, mimetype: parsed.mimetype, buffer: parsed.buffer, size: parsed.buffer.length } as Express.Multer.File;
    assertFileSignature(file);
    try {
      return (await this.upload.uploadFile(file, { folder: 'payroll/receipts', maxDimension: 1800 })).url;
    } catch (e) {
      this.logger.warn(`Receipt upload failed: ${(e as Error)?.message}`);
      throw new BadRequestException('The receipt could not be uploaded. Try again.');
    }
  }

  // ── Leave ───────────────────────────────────────────────────────────────────

  async balances(a: PayActor, adminId: string, day?: string) {
    await this.viewAs(a, adminId);
    const s = await this.settings();
    const year = leaveYear(day ?? pktDay(this.now()), s.leaveYearStartMonth);
    const rows: any[] = await this.leave.find({ adminId, status: { $in: ['approved', 'pending'] }, from: { $lte: year.to }, to: { $gte: year.from } }).lean();
    const data = s.leaveTypes.map((t) => {
      const days = (st: string) => rows.filter((r) => r.typeKey === t.key && r.status === st).reduce((n, r) => n + leaveDays(r.from, r.to, s.weeklyOff, r.halfDay, year), 0);
      const used = days('approved'), pending = days('pending');
      return { key: t.key, label: t.label, paid: t.paid, daysPerYear: t.daysPerYear, used, pending, remaining: t.daysPerYear == null ? null : Math.max(0, t.daysPerYear - used - pending) };
    });
    return { success: true, data: { year: year.label, from: year.from, to: year.to, types: data } };
  }
  async listLeave(a: PayActor, q: ListQueryDto) {
    const ids = await this.scope(a, q.adminId);
    const f: any = {};
    if (ids) f.adminId = { $in: ids };
    if (q.status) f.status = q.status;
    if (q.month) { f.from = { $lte: lastDay(q.month) }; f.to = { $gte: firstDay(q.month) }; }
    const rows: any[] = await this.leave.find(f).sort({ from: -1 }).limit(500).lean();
    return { success: true, data: await this.withNames(rows) };
  }
  async requestLeave(a: PayActor, dto: LeaveDto) {
    const adminId = dto.adminId && dto.adminId !== a.adminId ? dto.adminId : a.adminId;
    const forOther = adminId !== a.adminId;
    if (forOther) await this.assertCanManage(a, adminId);
    const s = await this.settings();
    const type = s.leaveTypes.find((t) => t.key === dto.typeKey);
    if (!type) throw new BadRequestException('Choose a leave type.');
    if (dto.to < dto.from) throw new BadRequestException('The leave ends before it starts.');
    const halfDay = !!dto.halfDay && dto.from === dto.to;
    const days = leaveDays(dto.from, dto.to, s.weeklyOff, halfDay);
    if (days <= 0) throw new BadRequestException('Those dates are only days off. Choose working days.');
    const overlap = await this.leave.findOne({ adminId, status: { $in: ['pending', 'approved'] }, from: { $lte: dto.to }, to: { $gte: dto.from } }).lean();
    if (overlap) throw new BadRequestException('There is already leave on some of those dates.');
    await this.assertBalance(adminId, type, dto.from, dto.to, halfDay, s, null);
    const doc: any = await this.leave.create({
      adminId, typeKey: type.key, from: dto.from, to: dto.to, halfDay, days, note: clean(dto.note),
      status: forOther ? 'approved' : 'pending', createdByAdminId: a.adminId,
      ...(forOther ? { decidedByAdminId: a.adminId, decidedAt: this.now() } : {}),
    });
    return { success: true, data: doc.toObject ? doc.toObject() : doc };
  }
  private async assertBalance(adminId: string, type: LeaveType, from: string, to: string, halfDay: boolean, s: Awaited<ReturnType<PayrollService['settings']>>, exceptId: string | null) {
    if (type.daysPerYear == null) return;
    const year = leaveYear(from, s.leaveYearStartMonth);
    const rows: any[] = await this.leave.find({ adminId, typeKey: type.key, status: { $in: ['approved', 'pending'] }, from: { $lte: year.to }, to: { $gte: year.from } }).lean();
    const taken = rows.filter((r) => String(r._id) !== exceptId).reduce((n, r) => n + leaveDays(r.from, r.to, s.weeklyOff, r.halfDay, year), 0);
    const want = leaveDays(from, to, s.weeklyOff, halfDay, year);
    if (taken + want > type.daysPerYear) {
      const left = Math.max(0, type.daysPerYear - taken);
      throw new BadRequestException(`Only ${left} day${left === 1 ? '' : 's'} of ${type.label.toLowerCase()} left this leave year. Use unpaid leave for the rest.`);
    }
  }
  async decideLeave(a: PayActor, id: string, dto: DecisionDto) {
    const l: any = isValidObjectId(id) ? await this.leave.findOne({ _id: id }).lean() : null;
    if (!l) throw new NotFoundException('Leave request not found.');
    await this.assertCanManage(a, l.adminId);
    if (l.status !== 'pending') throw new BadRequestException('This leave request was already decided.');
    if (dto.status === 'approved') {
      const s = await this.settings();
      const type = s.leaveTypes.find((t) => t.key === l.typeKey);
      if (type) await this.assertBalance(l.adminId, type, l.from, l.to, l.halfDay, s, String(l._id));
    }
    await this.leave.updateOne({ _id: id }, { $set: { status: dto.status, reason: clean(dto.reason), decidedByAdminId: a.adminId, decidedAt: this.now() } });
    return { success: true };
  }
  async cancelLeave(a: PayActor, id: string) {
    const l: any = isValidObjectId(id) ? await this.leave.findOne({ _id: id }).lean() : null;
    if (!l) throw new NotFoundException('Leave request not found.');
    if (!['pending', 'approved'].includes(l.status)) throw new BadRequestException('This leave is already closed.');
    const own = l.adminId === a.adminId;
    if (own && l.status === 'approved' && l.from <= pktDay(this.now())) throw new BadRequestException('Leave that has started can only be changed by your manager or finance.');
    if (!own) await this.assertCanManage(a, l.adminId);
    await this.leave.updateOne({ _id: id }, { $set: { status: 'cancelled', decidedByAdminId: a.adminId, decidedAt: this.now() } });
    return { success: true };
  }

  /** The first month whose payroll is still open, from `month` on. */
  private async openMonth(month: string): Promise<string> {
    let m = month;
    for (let i = 0; i < 3 && (await this.monthLocked(m)); i++) m = nextMonth(m);
    return m;
  }

  // ── Earnings ────────────────────────────────────────────────────────────────

  async earnings(a: PayActor, adminId: string, monthWanted?: string) {
    const view = await this.viewAs(a, adminId);
    const month = isMonth(monthWanted) ? monthWanted : currentMonth(this.now().getTime());
    const e = await this.computeFor(adminId, month);
    return { success: true, data: view === 'manager' ? managerView(e) : e };
  }

  /** Everyone on payroll this month, for finance (or a manager's team, incentives only). */
  async team(a: PayActor, monthWanted?: string) {
    const month = isMonth(monthWanted) ? monthWanted : currentMonth(this.now().getTime());
    const managed = a.finance ? null : await this.managedIds(a);
    if (managed && !managed.size) throw new ForbiddenException('You have no team in payroll.');
    const profiles: any[] = await this.profiles.find({ active: { $ne: false }, ...(managed ? { adminId: { $in: [...managed] } } : {}) }).lean();
    const names = await this.admins(profiles.map((p) => p.adminId));
    const rows: any[] = [];
    for (const p of profiles) {
      if (!names.has(String(p.adminId))) continue;
      const full = await this.computeFor(p.adminId, month, p);
      const e = managed ? managerView(full) : full;
      const sum = (cats: string[]) => e.earnings.filter((l) => cats.includes(l.category)).reduce((s, l) => s + l.amountPKR, 0);
      rows.push({
        adminId: p.adminId, name: names.get(String(p.adminId))?.name ?? '', designation: p.designation ?? null,
        fixedPKR: sum(['basic', 'allowance']), incentivesPKR: sum(['travel', 'commission', 'incentive']), bonusPKR: sum(['bonus']), claimsPKR: sum(['claim']),
        deductionsPKR: e.deductionsPKR, netPKR: e.netPKR, notes: e.notes,
      });
    }
    rows.sort((x, y) => String(x.name).localeCompare(String(y.name)));
    const [pendingClaims, pendingLeave, pendingEntries] = await Promise.all(
      [this.claims, this.leave, this.entries].map((m) => m.countDocuments({ status: 'pending', ...(m === this.leave ? {} : { isDelete: false }), ...(managed ? { adminId: { $in: [...managed] } } : {}) })),
    );
    return { success: true, data: { month, rows, totals: { netPKR: rows.reduce((s, r) => s + r.netPKR, 0) }, pending: { claims: pendingClaims, leave: pendingLeave, entries: pendingEntries } } };
  }

  /** Own pay page: profile, leave balances, this month so far. */
  async me(a: PayActor) {
    const [profile, balances, earnings] = await Promise.all([
      this.getProfile({ ...a, finance: false }, a.adminId),
      this.balances(a, a.adminId),
      this.computeFor(a.adminId, currentMonth(this.now().getTime())),
    ]);
    const s = await this.settings();
    return { success: true, data: { profile: profile.data, balances: balances.data, earnings, leaveTypes: s.leaveTypes, isManager: (await this.managedIds(a)).size > 0, isFinance: a.finance, isOwner: a.owner } };
  }

  /** Works out the month for one person from their profile, plan and what was recorded. */
  async computeFor(adminId: string, month: string, profileDoc?: any): Promise<Earnings> {
    const p: any = profileDoc ?? (await this.profiles.findOne({ adminId }).lean());
    const plan: any = p?.planId && isValidObjectId(p.planId) ? await this.plans.findOne({ _id: p.planId, isDelete: false }).lean() : null;
    const rules: IncentiveRule[] = plan?.rules ?? [];
    const perf: PerfConfig | null = plan?.performance ?? null;
    const { from, to } = monthRange(month);
    const range = { $gte: from, $lt: to };
    const has = (t: string) => rules.some((r) => r.type === t);
    const perfTargets = !!perf?.enabled && perf.basis === 'targets' && (p?.bonusTargetPKR ?? 0) > 0;
    const notes: string[] = [];

    const visits = has('visit') || perfTargets ? await this.visits.countDocuments({ adminId, isDelete: false, visitedAt: range }) : 0;

    let onboardings: number[] = [];
    let retainerStores = 0;
    if (has('onboarding') || has('retainer')) {
      const owned: any[] = await this.leads.find({ ownerAdminId: adminId, isDelete: false, storeId: { $ne: null } }).select('storeId').lean();
      const storeIds = [...new Set(owned.map((l) => String(l.storeId)))];
      if (storeIds.length) {
        const invoices: any[] = await this.db.repositories.platformPlanInvoiceModel
          .find({ storeId: { $in: storeIds }, isDelete: { $ne: true }, status: { $in: PAID_INVOICE }, paidAt: { $ne: null }, amountUSD: { $gt: 0 } })
          .select('storeId amountUSD refundedAmountUSD paidAt').sort({ paidAt: 1 }).lean();
        if (has('onboarding')) {
          const first = new Map<string, any>();
          for (const inv of invoices) if (!first.has(String(inv.storeId))) first.set(String(inv.storeId), inv);
          const inMonth = [...first.values()].filter((inv) => inv.paidAt >= from && inv.paidAt < to);
          const needsRate = rules.some((r) => r.type === 'onboarding' && (r.percent ?? 0) > 0);
          let rate = 0;
          if (needsRate && inMonth.length) {
            rate = ((await this.fx.getCurrentRate('PKR').catch(() => null)) as any)?.ratePerUSD ?? 0;
            if (!rate) notes.push('Add a PKR exchange rate in FX Settings to work out the % part of onboarding commission.');
          }
          onboardings = inMonth.map((inv) => Math.max(0, (inv.amountUSD ?? 0) - (inv.refundedAmountUSD ?? 0)) * rate);
        }
        if (has('retainer')) {
          const paidThisMonth = new Set(invoices.filter((inv) => inv.paidAt >= from && inv.paidAt < to).map((inv) => String(inv.storeId)));
          const subs: any[] = await this.db.repositories.sellerPlatformSubscriptionModel
            .find({ storeId: { $in: storeIds }, status: { $in: PAYING_SUB }, amountUSD: { $gt: 0 } }).select('storeId startedAt').lean();
          for (const sub of subs) if (!sub.startedAt || new Date(sub.startedAt) < to) paidThisMonth.add(String(sub.storeId));
          retainerStores = paidThisMonth.size;
        }
      }
    }

    const manual: Record<string, number> = {};
    if (has('manual')) {
      const rows: any[] = await this.entries.find({ adminId, month, status: 'approved', isDelete: false }).select('ruleKey units').lean();
      for (const r of rows) manual[r.ruleKey] = (manual[r.ruleKey] ?? 0) + (r.units ?? 0);
    }

    let achieved: number | null = null;
    if (perfTargets) {
      const goal: any = await this.targets.findOne({ adminId, month }).lean();
      if (goal) {
        const [won, acts]: [any[], number] = await Promise.all([
          this.leads.find({ ownerAdminId: adminId, isDelete: false, stage: 'won', wonAt: range }).select('dealValuePKR').lean(),
          this.activities.countDocuments({ adminId, type: { $in: CONTACT_TYPES }, createdAt: range }),
        ]);
        achieved = achievementPct({ wonDeals: won.length, wonValuePKR: won.reduce((s, l) => s + (l.dealValuePKR ?? 0), 0), activities: acts, visits }, goal);
      }
    }
    const scoreDoc: any = perf?.enabled && perf.basis === 'score' ? await this.scores.findOne({ adminId, month }).lean() : null;

    const claims: any[] = await this.claims.find({ adminId, status: 'approved', payMonth: month, isDelete: false }).lean();

    const s = await this.settings();
    const unpaidKeys = s.leaveTypes.filter((t) => !t.paid).map((t) => t.key);
    const window = { from: firstDay(month), to: lastDay(month) };
    const leaveRows: any[] = unpaidKeys.length
      ? await this.leave.find({ adminId, status: 'approved', typeKey: { $in: unpaidKeys }, from: { $lte: window.to }, to: { $gte: window.from } }).lean()
      : [];
    const unpaidLeaveDays = leaveRows.reduce((n, r) => n + leaveDays(r.from, r.to, s.weeklyOff, r.halfDay, window), 0);

    const result = computeEarnings({
      month,
      profile: { basicSalaryPKR: p?.basicSalaryPKR ?? 0, allowances: p?.allowances ?? [], joinDate: p?.joinDate ?? null, exitDate: p?.exitDate ?? null, bonusTargetPKR: p?.bonusTargetPKR ?? 0 },
      rules,
      perf,
      counts: { visits, onboardings, retainerStores, manual, achievementPct: achieved, score: scoreDoc?.score ?? null },
      claims: claims.map((c) => ({ id: String(c._id), category: c.category, amountPKR: c.amountPKR, note: c.note })),
      unpaidLeaveDays,
    });
    if (!p) result.notes.unshift('No pay profile yet: finance sets salary and incentives in People & Payroll.');
    result.notes.push(...notes);
    return result;
  }

  private async withNames(rows: any[]) {
    const ids = [...new Set(rows.flatMap((r) => [r.adminId, r.decidedByAdminId, r.createdByAdminId]).filter(Boolean).map(String))];
    const names = await this.admins(ids);
    const name = (id?: string | null) => (id ? (names.get(String(id))?.name ?? null) : null);
    return rows.map((r) => ({ ...r, _id: String(r._id), name: name(r.adminId), decidedByName: name(r.decidedByAdminId), createdByName: name(r.createdByAdminId) }));
  }
}
