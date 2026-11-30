/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { currentMonth } from '../sales-ops/sales-reports.util';
import { ExpenseClaim, PayAdvance, PayLine, PayProfile, PayRun } from './schemas/payroll.schemas';
import { PayrollService, type PayActor } from './payroll.service';
import type { AdjustmentDto, AdvanceDto, PayLinesDto, ReturnDto } from './payroll.dto';
import { MANAGER_CATEGORIES, firstDay, lastDay, pktDay, roundPKR } from './payroll.util';
import { csvCell, instalmentDue, lineTotals, type Adjustment, type PlannedRecovery } from './payroll-run.util';
import { buildPayslipPdf } from './payslip-pdf.util';

const PAY_METHOD_LABEL: Record<string, string> = { bank: 'Bank transfer', jazzcash: 'JazzCash', easypaisa: 'Easypaisa', cash: 'Cash' };

/**
 * The monthly payroll run: finance builds a draft from everyone's earnings, managers add extra bonuses for their
 * team, finance sends it for approval, the owner approves (which fixes every payslip, takes advance instalments and
 * settles the month's claims), then finance marks each person paid.
 */
@Injectable()
export class PayrollRunService {
  now = () => new Date();

  constructor(
    private readonly db: DatabaseService,
    private readonly payroll: PayrollService,
    @InjectModel(PayRun.name) private readonly runs: Model<any>,
    @InjectModel(PayLine.name) private readonly lines: Model<any>,
    @InjectModel(PayAdvance.name) private readonly advances: Model<any>,
    @InjectModel(PayProfile.name) private readonly profiles: Model<any>,
    @InjectModel(ExpenseClaim.name) private readonly claims: Model<any>,
  ) {}

  private requireFinance(a: PayActor) {
    if (!a.finance) throw new ForbiddenException('Only the owner or finance (payroll permission) can do this.');
  }
  private async managed(a: PayActor): Promise<Set<string>> {
    const rows: any[] = await this.profiles.find({ managerAdminId: a.adminId }).select('adminId').lean();
    return new Set(rows.map((r) => String(r.adminId)));
  }
  private async run(id: string) {
    const r: any = isValidObjectId(id) ? await this.runs.findById(id).lean() : null;
    if (!r) throw new NotFoundException('Payroll run not found.');
    return r;
  }
  private async line(runId: string, lineId: string) {
    const l: any = isValidObjectId(lineId) ? await this.lines.findOne({ _id: lineId, runId }).lean() : null;
    if (!l) throw new NotFoundException('Payslip not found.');
    return l;
  }
  private async names(ids: string[]) {
    const rows: any[] = await this.db.repositories.adminModel.find({ _id: { $in: ids.filter((x) => isValidObjectId(x)) } }).select('name email').lean();
    return new Map(rows.map((r) => [String(r._id), r.name ?? r.email]));
  }

  // ── List and read ───────────────────────────────────────────────────────────

  async list(a: PayActor) {
    const team = a.finance ? null : await this.managed(a);
    if (team && !team.size) throw new ForbiddenException('Only finance and team managers see payroll runs.');
    const rows: any[] = await this.runs.find({}).sort({ month: -1 }).limit(36).lean();
    return { success: true, data: rows.map((r) => ({ _id: String(r._id), month: r.month, status: r.status, calculatedAt: r.calculatedAt, approvedAt: r.approvedAt, paidAt: r.paidAt, ...(team ? {} : { totals: r.totals }) })) };
  }

  /** Finance: every payslip. A manager: their team's lines with incentives, bonus, claims and extra bonuses only. */
  async get(a: PayActor, id: string) {
    const r = await this.run(id);
    const team = a.finance ? null : await this.managed(a);
    if (team && !team.size) throw new ForbiddenException('Only finance and team managers see payroll runs.');
    const rows: any[] = await this.lines.find({ runId: String(r._id), ...(team ? { adminId: { $in: [...team] } } : {}) }).sort({ 'snapshot.name': 1 }).lean();
    const people = await this.names([r.createdByAdminId, r.submittedByAdminId, r.approvedByAdminId].filter(Boolean));
    const lines = rows.map((l) => {
      const base = { ...l, _id: String(l._id) };
      if (!team) return base;
      const earnings = (l.earnings ?? []).filter((e: any) => MANAGER_CATEGORIES.includes(e.category));
      const adjustments = (l.adjustments ?? []).filter((x: any) => x.kind === 'bonus');
      return { _id: String(l._id), adminId: l.adminId, month: l.month, snapshot: { name: l.snapshot?.name, designation: l.snapshot?.designation }, earnings, adjustments, notes: [], incentivesPKR: earnings.reduce((s: number, e: any) => s + e.amountPKR, 0) + adjustments.reduce((s: number, x: any) => s + x.amountPKR, 0) };
    });
    return {
      success: true,
      data: {
        run: { ...r, _id: String(r._id), createdByName: people.get(r.createdByAdminId) ?? null, submittedByName: people.get(r.submittedByAdminId) ?? null, approvedByName: people.get(r.approvedByAdminId) ?? null, ...(team ? { totals: null } : {}) },
        lines,
        view: team ? 'manager' : 'finance',
      },
    };
  }

  // ── Build ───────────────────────────────────────────────────────────────────

  async create(a: PayActor, month: string) {
    this.requireFinance(a);
    if (month > currentMonth(this.now().getTime())) throw new BadRequestException('Payroll can only be run for this month or an earlier one.');
    if (await this.runs.findOne({ month }).lean()) throw new BadRequestException('There is already a payroll run for that month.');
    const created: any = await this.runs.create({ month, status: 'draft', createdByAdminId: a.adminId });
    await this.calculate(String(created._id), month);
    return this.get(a, String(created._id));
  }

  async recalculate(a: PayActor, id: string) {
    this.requireFinance(a);
    const r = await this.run(id);
    if (r.status !== 'draft') throw new BadRequestException('Only a draft can be recalculated. Send it back to draft first.');
    await this.calculate(String(r._id), r.month);
    return this.get(a, id);
  }

  /** Rebuilds every line from current data, keeping the adjustments already made. */
  private async calculate(runId: string, month: string) {
    const from = firstDay(month), to = lastDay(month);
    const profiles: any[] = await this.profiles.find({ active: { $ne: false } }).lean();
    const inMonth = profiles.filter((p) => (!p.joinDate || p.joinDate <= to) && (!p.exitDate || p.exitDate >= from));
    const names = await this.names(inMonth.map((p) => p.adminId));
    const settings = await this.payroll.settings();
    const existing: any[] = await this.lines.find({ runId }).lean();
    const keep = new Map(existing.map((l) => [l.adminId, l]));
    const ids = new Set<string>();
    for (const p of inMonth) {
      if (!names.has(String(p.adminId))) continue;
      ids.add(p.adminId);
      const e = await this.payroll.computeFor(p.adminId, month, p);
      const adv: any[] = await this.advances.find({ adminId: p.adminId, status: 'active', givenOn: { $lte: to } }).sort({ givenOn: 1 }).lean();
      const planned: PlannedRecovery[] = adv
        .map((x) => ({ advanceId: String(x._id), label: x.kind === 'loan' ? 'Loan instalment' : 'Advance recovery', amountPKR: instalmentDue(x) }))
        .filter((x) => x.amountPKR > 0);
      const claimIds = (e.earnings.filter((l) => l.category === 'claim').map((l) => l.code.replace('claim:', '')));
      const adjustments: Adjustment[] = (keep.get(p.adminId)?.adjustments ?? []);
      const t = lineTotals({
        earnings: e.earnings, leaveDeductions: e.deductions, adjustments, recoveries: planned, bands: settings.taxBands,
        eobi: p.eobi ? { employeePKR: settings.eobiEmployeePKR, employerPKR: settings.eobiEmployerPKR } : null,
      });
      const snapshot = {
        name: names.get(String(p.adminId)), designation: p.designation ?? null, department: p.department ?? null, employeeCode: p.employeeCode ?? null,
        joinDate: p.joinDate ?? null, cnic: p.cnic ?? null, ntn: p.ntn ?? null, payMethod: p.payMethod ?? 'bank', bankName: p.bankName ?? null,
        accountTitle: p.accountTitle ?? null, accountNumber: p.accountNumber ?? null, eobi: !!p.eobi, basicSalaryPKR: p.basicSalaryPKR ?? 0,
        payableDays: e.payableDays, totalDays: e.totalDays,
      };
      await this.lines.updateOne(
        { runId, adminId: p.adminId },
        { $set: {
          month, snapshot, earnings: e.earnings, leaveDeductions: e.deductions, plannedRecoveries: planned, recoveries: t.recoveries,
          deductions: t.deductions, claimIds, grossPKR: t.grossPKR, taxablePKR: t.taxablePKR, taxPKR: t.taxPKR,
          eobiEmployeePKR: t.eobiEmployeePKR, eobiEmployerPKR: t.eobiEmployerPKR, totalDeductionsPKR: t.totalDeductionsPKR, netPKR: t.netPKR,
          notes: [...e.notes, ...t.notes],
        } },
        { upsert: true },
      );
    }
    // People no longer on payroll this month drop out of the draft.
    const gone = existing.filter((l) => !ids.has(l.adminId)).map((l) => l._id);
    for (const g of gone) await this.lines.deleteOne({ _id: g });
    await this.retotal(runId, { calculatedAt: this.now() });
  }

  /** Recomputes one line's totals after an adjustment (draft only). */
  private async refreshLine(l: any) {
    const settings = await this.payroll.settings();
    const t = lineTotals({
      earnings: l.earnings, leaveDeductions: l.leaveDeductions, adjustments: l.adjustments ?? [], recoveries: l.plannedRecoveries ?? [], bands: settings.taxBands,
      eobi: l.snapshot?.eobi ? { employeePKR: settings.eobiEmployeePKR, employerPKR: settings.eobiEmployerPKR } : null,
    });
    await this.lines.updateOne({ _id: l._id }, { $set: {
      recoveries: t.recoveries, deductions: t.deductions, grossPKR: t.grossPKR, taxablePKR: t.taxablePKR, taxPKR: t.taxPKR,
      eobiEmployeePKR: t.eobiEmployeePKR, eobiEmployerPKR: t.eobiEmployerPKR, totalDeductionsPKR: t.totalDeductionsPKR, netPKR: t.netPKR,
    } });
  }

  private async retotal(runId: string, extra: Record<string, unknown> = {}) {
    const rows: any[] = await this.lines.find({ runId }).lean();
    const sum = (k: string) => rows.reduce((s, l) => s + (l[k] ?? 0), 0);
    const totals = {
      people: rows.length, grossPKR: sum('grossPKR'), taxPKR: sum('taxPKR'), eobiEmployeePKR: sum('eobiEmployeePKR'), eobiEmployerPKR: sum('eobiEmployerPKR'),
      deductionsPKR: sum('totalDeductionsPKR'), netPKR: sum('netPKR'), paidPKR: rows.filter((l) => l.status === 'paid').reduce((s, l) => s + l.netPKR, 0),
      unpaid: rows.filter((l) => l.status !== 'paid').length,
    };
    await this.runs.updateOne({ _id: runId }, { $set: { totals, ...extra } });
    return totals;
  }

  // ── Adjustments ─────────────────────────────────────────────────────────────

  async addAdjustment(a: PayActor, runId: string, lineId: string, dto: AdjustmentDto) {
    const r = await this.run(runId);
    if (r.status !== 'draft') throw new BadRequestException('This payroll is no longer a draft.');
    const l = await this.line(String(r._id), lineId);
    if (!a.finance) {
      if (dto.kind !== 'bonus') throw new ForbiddenException('Managers can add an extra bonus; finance handles deductions and tax.');
      if (l.adminId === a.adminId || !(await this.managed(a)).has(l.adminId)) throw new ForbiddenException('You can only add a bonus for people in your team.');
    }
    if (dto.kind !== 'tax' && dto.amountPKR <= 0) throw new BadRequestException('Enter an amount above zero.');
    const adj = { kind: dto.kind, label: dto.label.trim(), amountPKR: roundPKR(dto.amountPKR), note: dto.note?.trim() || null, byAdminId: a.adminId, at: this.now() };
    await this.lines.updateOne({ _id: l._id }, { $push: { adjustments: adj } });
    await this.refreshLine(await this.line(String(r._id), lineId));
    await this.retotal(String(r._id));
    return this.get(a, runId);
  }

  async removeAdjustment(a: PayActor, runId: string, lineId: string, adjId: string) {
    const r = await this.run(runId);
    if (r.status !== 'draft') throw new BadRequestException('This payroll is no longer a draft.');
    const l = await this.line(String(r._id), lineId);
    const adj = (l.adjustments ?? []).find((x: any) => String(x._id) === adjId);
    if (!adj) throw new NotFoundException('Adjustment not found.');
    if (!a.finance && adj.byAdminId !== a.adminId) throw new ForbiddenException('You can only remove what you added.');
    await this.lines.updateOne({ _id: l._id }, { $pull: { adjustments: { _id: adj._id } } });
    await this.refreshLine(await this.line(String(r._id), lineId));
    await this.retotal(String(r._id));
    return this.get(a, runId);
  }

  // ── Approval and payment ────────────────────────────────────────────────────

  async submit(a: PayActor, id: string) {
    this.requireFinance(a);
    const r = await this.run(id);
    if (r.status !== 'draft') throw new BadRequestException('Only a draft can be sent for approval.');
    const s = await this.payroll.settings();
    if (!s.taxConfirmedAt) throw new BadRequestException('Confirm the tax slabs and EOBI amounts in Settings before sending payroll for approval.');
    if (!(await this.lines.countDocuments({ runId: String(r._id) }))) throw new BadRequestException('There is no one in this payroll.');
    await this.runs.updateOne({ _id: r._id }, { $set: { status: 'pending_approval', submittedAt: this.now(), submittedByAdminId: a.adminId, returnNote: null } });
    return this.get(a, id);
  }

  async sendBack(a: PayActor, id: string, dto: ReturnDto) {
    if (!a.finance) throw new ForbiddenException('Only the owner or finance can send payroll back.');
    const r = await this.run(id);
    if (r.status !== 'pending_approval') throw new BadRequestException('Only payroll waiting for approval can be sent back.');
    await this.runs.updateOne({ _id: r._id }, { $set: { status: 'draft', returnNote: dto.note?.trim() || null } });
    return this.get(a, id);
  }

  /** The owner's final yes: payslips are fixed, advance instalments taken and the month's claims settled. */
  async approve(a: PayActor, id: string) {
    if (!a.owner) throw new ForbiddenException('Only the owner (a Super Admin) can approve payroll.');
    const r = await this.run(id);
    if (r.status !== 'pending_approval') throw new BadRequestException('Only payroll waiting for approval can be approved.');
    const rows: any[] = await this.lines.find({ runId: String(r._id) }).lean();
    for (const l of rows) {
      for (const rec of l.recoveries ?? []) {
        const adv: any = await this.advances.findById(rec.advanceId).lean();
        if (!adv) continue;
        const recovered = (adv.recoveredPKR ?? 0) + rec.amountPKR;
        await this.advances.updateOne({ _id: adv._id }, {
          $set: { recoveredPKR: recovered, status: recovered >= adv.amountPKR ? 'closed' : 'active' },
          $push: { recoveries: { runId: String(r._id), month: r.month, amountPKR: rec.amountPKR } },
        });
      }
      if (l.claimIds?.length) await this.claims.updateMany({ _id: { $in: l.claimIds.filter((x: string) => isValidObjectId(x)) } }, { $set: { paidRunId: String(r._id) } });
    }
    await this.runs.updateOne({ _id: r._id }, { $set: { status: 'approved', approvedAt: this.now(), approvedByAdminId: a.adminId } });
    return this.get(a, id);
  }

  async markPaid(a: PayActor, id: string, dto: PayLinesDto) {
    this.requireFinance(a);
    const r = await this.run(id);
    if (r.status !== 'approved' && r.status !== 'paid') throw new BadRequestException('Payroll has to be approved before anyone is marked paid.');
    const ids = dto.lineIds.filter((x) => isValidObjectId(x));
    if (!ids.length) throw new BadRequestException('Choose who was paid.');
    await this.lines.updateMany({ runId: String(r._id), _id: { $in: ids }, status: { $ne: 'paid' } }, { $set: {
      status: 'paid', paidOn: dto.paidOn, paidMethod: dto.method, paidReference: dto.reference?.trim() || null, paidByAdminId: a.adminId,
    } });
    const totals = await this.retotal(String(r._id));
    if (totals.unpaid === 0) await this.runs.updateOne({ _id: r._id }, { $set: { status: 'paid', paidAt: this.now() } });
    return this.get(a, id);
  }

  /** Bank / wallet sheet for the approved payroll, one row per person. */
  async exportCsv(a: PayActor, id: string) {
    this.requireFinance(a);
    const r = await this.run(id);
    const rows: any[] = await this.lines.find({ runId: String(r._id) }).sort({ 'snapshot.name': 1 }).lean();
    const head = ['Name', 'Employee code', 'CNIC', 'Paid by', 'Bank', 'Account title', 'Account / IBAN / wallet', 'Gross', 'Tax', 'EOBI', 'Other deductions', 'Net pay', 'Status', 'Paid on', 'Reference'];
    const body = rows.map((l) => {
      const s = l.snapshot ?? {};
      const other = l.totalDeductionsPKR - l.taxPKR - l.eobiEmployeePKR;
      return [s.name, s.employeeCode, s.cnic, PAY_METHOD_LABEL[s.payMethod] ?? s.payMethod, s.bankName, s.accountTitle, s.accountNumber, l.grossPKR, l.taxPKR, l.eobiEmployeePKR, other, l.netPKR, l.status, l.paidOn, l.paidReference].map(csvCell).join(',');
    });
    return { filename: `payroll-${r.month}.csv`, csv: '﻿' + [head.map(csvCell).join(','), ...body].join('\r\n') };
  }

  // ── Payslips ────────────────────────────────────────────────────────────────

  async myPayslips(a: PayActor) {
    const done: any[] = await this.runs.find({ status: { $in: ['approved', 'paid'] } }).select('_id month status').lean();
    const runIds = done.map((r) => String(r._id));
    const rows: any[] = runIds.length ? await this.lines.find({ adminId: a.adminId, runId: { $in: runIds } }).sort({ month: -1 }).lean() : [];
    return { success: true, data: rows.map((l) => ({ _id: String(l._id), runId: l.runId, month: l.month, grossPKR: l.grossPKR, totalDeductionsPKR: l.totalDeductionsPKR, netPKR: l.netPKR, status: l.status, paidOn: l.paidOn })) };
  }

  /** One payslip: its owner (once approved) or finance. */
  async payslip(a: PayActor, lineId: string) {
    const l: any = isValidObjectId(lineId) ? await this.lines.findById(lineId).lean() : null;
    if (!l) throw new NotFoundException('Payslip not found.');
    const r = await this.run(l.runId);
    if (!a.finance) {
      if (l.adminId !== a.adminId) throw new ForbiddenException('You can only see your own payslips.');
      if (r.status !== 'approved' && r.status !== 'paid') throw new ForbiddenException('Your payslip appears once payroll is approved.');
    }
    return { success: true, data: { ...l, _id: String(l._id), runStatus: r.status } };
  }

  async payslipPdf(a: PayActor, lineId: string) {
    const l = (await this.payslip(a, lineId)).data;
    const buffer = await buildPayslipPdf(l, { generatedOn: pktDay(this.now()) });
    const name = String(l.snapshot?.name ?? 'payslip').replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    return { buffer, filename: `payslip-${l.month}-${name}.pdf` };
  }

  // ── Advances and loans ──────────────────────────────────────────────────────

  async listAdvances(a: PayActor, adminId?: string) {
    const f: any = {};
    if (!a.finance) f.adminId = a.adminId;
    else if (adminId) f.adminId = adminId;
    const rows: any[] = await this.advances.find(f).sort({ givenOn: -1 }).limit(300).lean();
    const names = await this.names([...new Set(rows.map((r) => r.adminId))]);
    return { success: true, data: rows.map((r) => ({ ...r, _id: String(r._id), name: names.get(r.adminId) ?? null, remainingPKR: Math.max(0, r.amountPKR - (r.recoveredPKR ?? 0)) })) };
  }
  async addAdvance(a: PayActor, dto: AdvanceDto) {
    this.requireFinance(a);
    if (!isValidObjectId(dto.adminId) || !(await this.profiles.findOne({ adminId: dto.adminId }).lean())) throw new BadRequestException('Set up this person’s pay profile first.');
    if (dto.installmentPKR > dto.amountPKR) throw new BadRequestException('The monthly instalment is more than the amount.');
    const doc: any = await this.advances.create({
      adminId: dto.adminId, kind: dto.kind, amountPKR: roundPKR(dto.amountPKR), installmentPKR: roundPKR(dto.installmentPKR), givenOn: dto.givenOn,
      note: dto.note?.trim() || null, createdByAdminId: a.adminId, status: 'active', recoveredPKR: 0, recoveries: [],
    });
    return { success: true, data: doc.toObject ? doc.toObject() : doc };
  }
  /** Stops recovering (written off or repaid outside payroll). */
  async closeAdvance(a: PayActor, id: string) {
    this.requireFinance(a);
    const adv: any = isValidObjectId(id) ? await this.advances.findById(id).lean() : null;
    if (!adv) throw new NotFoundException('Advance not found.');
    await this.advances.updateOne({ _id: adv._id }, { $set: { status: 'closed' } });
    return { success: true };
  }
}
