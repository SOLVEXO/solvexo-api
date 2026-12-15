/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Model, Types } from 'mongoose';
import { BUSY, JobLeaseService } from '../common/job-lease/job-lease.service';
import { addInterval } from './custom-invoice-totals.util';
import { CustomInvoice, CustomInvoiceSchedule, SCHEDULE_INTERVALS, ScheduleInterval } from './custom-invoice.schemas';
import { Actor, CustomInvoicesService, InvoiceInput } from './custom-invoices.service';

export interface ScheduleInput extends InvoiceInput {
  name?: string; interval?: string; startDate?: string; endAfterCount?: number | null; autoSend?: boolean;
}

const SYSTEM: Actor = { id: 'system', name: 'Recurring schedule' };

/**
 * Recurring invoices: the same invoice made every month, quarter or year (e.g. a monthly maintenance retainer). Each run
 * makes one finalized invoice and, when autoSend is on, emails it. The hourly job is single-instance (Mongo lease) and
 * a run can never make two invoices (unique scheduleId + runKey).
 */
@Injectable()
export class CustomInvoiceSchedulesService {
  private readonly log = new Logger(CustomInvoiceSchedulesService.name);

  constructor(
    @InjectModel(CustomInvoiceSchedule.name) private readonly schedules: Model<any>,
    @InjectModel(CustomInvoice.name) private readonly invoices: Model<any>,
    private readonly invoicesSvc: CustomInvoicesService,
    private readonly lease: JobLeaseService,
  ) {}

  private oid(id: string) { if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Schedule not found'); return id; }
  private view(s: any) { return s ? { ...s, _id: String(s._id) } : null; }

  async list() {
    const rows: any[] = await this.schedules.find({}).sort({ status: 1, nextRunAt: 1 }).limit(200).lean();
    return rows.map((r) => this.view(r));
  }

  async get(id: string) {
    const s = await this.schedules.findById(this.oid(id)).lean();
    if (!s) throw new NotFoundException('Schedule not found');
    const recent: any[] = await this.invoices.find({ scheduleId: id }).select('number status total currency issueDate paidAt').sort({ createdAt: -1 }).limit(12).lean();
    return { ...this.view(s), invoices: recent.map((r) => ({ ...r, _id: String(r._id) })) };
  }

  private async clean(body: ScheduleInput, base?: any) {
    const content = await this.invoicesSvc.buildContent(body, base);
    if (!content.lines.length) throw new BadRequestException('Add at least one line.');
    if (!(content.total > 0)) throw new BadRequestException('The invoice total must be above 0.');
    const name = String(body.name ?? base?.name ?? '').trim().slice(0, 120) || content.lines[0].description;
    const interval = String(body.interval ?? base?.interval ?? '') as ScheduleInterval;
    if (!(SCHEDULE_INTERVALS as readonly string[]).includes(interval)) throw new BadRequestException('Choose monthly, quarterly or yearly.');
    const endRaw = body.endAfterCount !== undefined ? body.endAfterCount : base?.endAfterCount ?? null;
    const endAfterCount = endRaw === null || endRaw === undefined || (endRaw as any) === '' ? null : Math.trunc(Number(endRaw));
    if (endAfterCount !== null && !(endAfterCount >= 1 && endAfterCount <= 120)) throw new BadRequestException('Stop after 1 to 120 invoices, or leave it blank to keep going.');
    const { client: _c, subtotal: _s, discountAmount: _d, taxAmount: _t, total: _tt, ...template } = content;
    return { ...template, lines: content.lines, name, interval, endAfterCount, autoSend: body.autoSend !== undefined ? !!body.autoSend : base?.autoSend ?? true };
  }

  async create(body: ScheduleInput, by: Actor) {
    const data = await this.clean(body);
    const start = body.startDate ? new Date(body.startDate) : new Date();
    if (Number.isNaN(start.getTime())) throw new BadRequestException('Enter a valid start date.');
    if (start.getTime() < Date.now() - 86_400_000) throw new BadRequestException('The first invoice date cannot be in the past.');
    const s = await this.schedules.create({ ...data, startDate: start, nextRunAt: start, status: 'active', createdBy: by.id });
    return this.view(s.toObject());
  }

  /** Changes apply to the invoices still to come; ones already made stay as they are. */
  async update(id: string, body: ScheduleInput) {
    const s: any = await this.schedules.findById(this.oid(id)).lean();
    if (!s) throw new NotFoundException('Schedule not found');
    if (s.status === 'ended') throw new BadRequestException('This schedule has ended. Make a new one.');
    const data = await this.clean(body, s);
    const set: Record<string, unknown> = { ...data };
    if (data.endAfterCount !== null && s.runCount >= data.endAfterCount) Object.assign(set, { status: 'ended', nextRunAt: null });
    await this.schedules.updateOne({ _id: s._id }, { $set: set });
    return this.get(id);
  }

  async pause(id: string) {
    const r = await this.schedules.updateOne({ _id: this.oid(id), status: 'active' }, { $set: { status: 'paused' } });
    if (!r.modifiedCount) throw new BadRequestException('Only an active schedule can be paused.');
    return this.get(id);
  }

  /** Resuming never back-fills missed periods: the next invoice is the next date from today. */
  async resume(id: string) {
    const s: any = await this.schedules.findById(this.oid(id)).lean();
    if (!s || s.status !== 'paused') throw new BadRequestException('Only a paused schedule can be resumed.');
    const now = new Date();
    const anchor = new Date(s.startDate).getUTCDate();
    let next = new Date(s.nextRunAt ?? s.startDate);
    while (next < now) next = addInterval(next, s.interval, anchor);
    await this.schedules.updateOne({ _id: s._id, status: 'paused' }, { $set: { status: 'active', nextRunAt: next } });
    return this.get(id);
  }

  async end(id: string) {
    await this.schedules.updateOne({ _id: this.oid(id) }, { $set: { status: 'ended', nextRunAt: null } });
    return this.get(id);
  }

  /** Makes the next invoice now (it counts as the next run; the following date moves on). */
  async runNow(id: string) {
    const s: any = await this.schedules.findById(this.oid(id)).lean();
    if (!s || s.status !== 'active') throw new BadRequestException('Only an active schedule can run.');
    const invoice = await this.runOne(s, new Date());
    if (!invoice) throw new BadRequestException('This run was already made a moment ago.');
    return invoice;
  }

  /**
   * One run: claim it (move nextRunAt on, atomically, so no other worker makes it too), make the invoice from the
   * template, finalize and send. The invoice's unique runKey is the second guard.
   */
  private async runOne(s: any, now: Date) {
    const runIndex = s.runCount;
    const nextCount = runIndex + 1;
    const ended = s.endAfterCount !== null && nextCount >= s.endAfterCount;
    // The following date: one interval after this run's own date (a late or early run does not shift the cycle).
    const next = ended ? null : addInterval(new Date(s.nextRunAt ?? now), s.interval, new Date(s.startDate).getUTCDate());
    const claim = await this.schedules.updateOne({ _id: s._id, status: 'active', runCount: runIndex }, {
      $set: { runCount: nextCount, nextRunAt: next, ...(ended ? { status: 'ended' } : {}), lastError: null },
    });
    if (!claim.modifiedCount) return null;
    try {
      const draft: any = await this.invoicesSvc.create({ ...s, clientId: s.clientId }, SYSTEM, { scheduleId: String(s._id), runKey: `run-${runIndex}` });
      const inv: any = s.autoSend ? await this.invoicesSvc.send(draft._id, SYSTEM).catch(async (e) => {
        this.log.warn(`Recurring invoice ${draft._id} made but not emailed: ${e?.message}`);
        await this.schedules.updateOne({ _id: s._id }, { $set: { lastError: `Invoice made but not emailed: ${e?.message ?? 'email failed'}` } });
        return this.invoicesSvc.get(draft._id);
      }) : await this.invoicesSvc.finalize(draft._id, SYSTEM);
      await this.schedules.updateOne({ _id: s._id }, { $set: { lastInvoiceId: String(inv._id) } });
      return inv;
    } catch (e: any) {
      if (e?.code === 11000) return null; // this run's invoice already exists
      this.log.error(`Recurring schedule ${s._id} run ${runIndex} failed: ${e?.message}`);
      await this.schedules.updateOne({ _id: s._id }, { $set: { lastError: String(e?.message ?? 'Run failed').slice(0, 300) } });
      return null;
    }
  }

  @Cron('5 * * * *')
  async runDue(now: Date = new Date()) {
    const out = await this.lease.withLease('custom-invoice-schedules', 10 * 60_000, async () => {
      const due: any[] = await this.schedules.find({ status: 'active', nextRunAt: { $ne: null, $lte: now } }).limit(200).lean();
      let made = 0;
      for (const s of due) if (await this.runOne(s, now)) made++;
      return { made };
    });
    return out === BUSY ? { made: 0, busy: true } : out;
  }
}
