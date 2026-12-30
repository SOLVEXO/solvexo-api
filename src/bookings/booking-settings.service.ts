/* eslint-disable prettier/prettier */
import { loadStoreClock, storeDayKey } from '../common/store-timezone.util';
import { BadRequestException, ForbiddenException, Injectable, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { BookingSettings, BookingSettingsDocument, GUEST_FIELD_RULES, GuestFieldRule } from './schemas/booking-settings.schema';
import { BookingAgent, BookingAgentDocument } from './schemas/booking-agent.schema';

export interface EffectiveBookingSettings {
  allowGuest: boolean;
  guestName: GuestFieldRule;
  guestPhone: GuestFieldRule;
  guestEmail: GuestFieldRule;
  guestNote: GuestFieldRule;
  smsReminders: boolean;
  sensitiveRetentionDays: number;
  closedDays: { date: string; reason: string }[];
}

const DEFAULTS: EffectiveBookingSettings = { allowGuest: false, guestName: 'required', guestPhone: 'required', guestEmail: 'required', guestNote: 'optional', smsReminders: false, sensitiveRetentionDays: 30, closedDays: [] };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CLOSED_DAYS = 400;

/** Store-wide booking rules the seller controls: guest booking (and which contact details to ask) and holidays for every service. */
@Injectable()
export class BookingSettingsService {
  constructor(
    private readonly db: DatabaseService,
    @InjectModel(BookingSettings.name) private readonly model: Model<BookingSettingsDocument>,
    @Optional() @InjectModel(BookingAgent.name) private readonly agentModel?: Model<BookingAgentDocument>,
  ) {}

  async get(storeId: string): Promise<EffectiveBookingSettings> {
    const row: any = await this.model.findOne({ storeId: String(storeId) }).lean();
    if (!row) return { ...DEFAULTS, closedDays: [] };
    return {
      allowGuest: !!row.allowGuest,
      guestName: row.guestName ?? DEFAULTS.guestName,
      guestPhone: row.guestPhone ?? DEFAULTS.guestPhone,
      guestEmail: row.guestEmail ?? DEFAULTS.guestEmail,
      guestNote: row.guestNote ?? DEFAULTS.guestNote,
      smsReminders: !!row.smsReminders,
      sensitiveRetentionDays: row.sensitiveRetentionDays ?? DEFAULTS.sensitiveRetentionDays,
      closedDays: (row.closedDays ?? []).map((d: any) => ({ date: d.date, reason: d.reason ?? '' })),
    };
  }

  /** What the booking page needs to know (no reasons for the days off, those are the seller's business). */
  async publicView(storeId: string) {
    const s = await this.get(storeId);
    const today = storeDayKey(new Date(), await loadStoreClock(this.db.repositories.storeModel, storeId));
    return {
      allowGuest: s.allowGuest,
      fields: { name: s.guestName, phone: s.guestPhone, email: s.guestEmail, note: s.guestNote },
      closedDays: s.closedDays.map((d) => d.date).filter((d) => d >= today),
      // The booking page only shows the "agent code" box when the store really has agents.
      hasAgents: !!(await this.agentModel?.exists({ storeId: String(storeId), isDelete: false, status: 'active' })),
    };
  }

  async isClosed(storeId: string, dateStr: string): Promise<boolean> {
    const row: any = await this.model.findOne({ storeId: String(storeId), 'closedDays.date': dateStr }).select('_id').lean();
    return !!row;
  }

  /** 403 unless this seller owns the store. */
  async assertOwner(sellerId: string, storeId: string): Promise<void> {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
  }

  async update(sellerId: string, storeId: string, body: any) {
    await this.assertOwner(sellerId, storeId);
    const set: any = {};
    if (body?.allowGuest !== undefined) {
      if (typeof body.allowGuest !== 'boolean') throw new BadRequestException('allowGuest must be true or false');
      set.allowGuest = body.allowGuest;
    }
    if (body?.smsReminders !== undefined) {
      if (typeof body.smsReminders !== 'boolean') throw new BadRequestException('smsReminders must be true or false');
      set.smsReminders = body.smsReminders;
    }
    if (body?.sensitiveRetentionDays !== undefined) {
      const n = Number(body.sensitiveRetentionDays);
      if (!Number.isInteger(n) || n < 1 || n > 365) throw new BadRequestException('Keep ID numbers for 1 to 365 days after the trip.');
      set.sensitiveRetentionDays = n;
    }
    for (const k of ['guestName', 'guestPhone'] as const) {
      if (body?.[k] === undefined) continue;
      if (!GUEST_FIELD_RULES.includes(body[k])) throw new BadRequestException(`${k} must be required, optional or hidden`);
      // The booking form always shows a phone box (reminders), so "hidden" only exists for the name.
      if (k === 'guestPhone' && body[k] === 'hidden') throw new BadRequestException('The phone number can be required or optional, not hidden.');
      set[k] = body[k];
    }
    // The email is always asked from a guest: the confirmation mail carries the link they use to cancel or move the appointment.
    if (body?.guestEmail !== undefined && body.guestEmail !== 'required') throw new BadRequestException('A guest must always give an email: it carries their cancel / reschedule link.');
    let conflicts: { date: string; count: number }[] = [];
    if (body?.closedDays !== undefined) {
      if (!Array.isArray(body.closedDays) || body.closedDays.length > MAX_CLOSED_DAYS) throw new BadRequestException('closedDays must be a list of at most 400 days');
      const seen = new Map<string, string>();
      for (const d of body.closedDays) {
        const date = typeof d?.date === 'string' ? d.date : '';
        if (!DATE_RE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) throw new BadRequestException('Every closed day needs a valid date (YYYY-MM-DD)');
        seen.set(date, typeof d?.reason === 'string' ? d.reason.trim().slice(0, 100) : '');
      }
      set.closedDays = [...seen.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, reason]) => ({ date, reason }));
      const today = storeDayKey(new Date(), await loadStoreClock(this.db.repositories.storeModel, storeId));
      for (const day of set.closedDays) {
        if (day.date < today) continue;
        const start = new Date(`${day.date}T00:00:00.000Z`);
        const end = new Date(start.getTime() + 24 * 3_600_000);
        // eslint-disable-next-line no-await-in-loop
        const count = await this.db.repositories.bookingModel.countDocuments({ storeId: String(storeId), status: { $in: ['pending_payment', 'confirmed'] }, date: { $gte: start, $lt: end } });
        if (count > 0) conflicts.push({ date: day.date, count });
      }
    }
    if (Object.keys(set).length) await this.model.updateOne({ storeId: String(storeId) }, { $set: set, $setOnInsert: { storeId: String(storeId) } }, { upsert: true });
    return { success: true, data: await this.get(storeId), conflicts };
  }

  /**
   * Called by BookingsService.book for a guest session: refuses when the seller has not allowed guests and checks the
   * details the seller asked for. `have` = what the guest actually supplied.
   */
  async assertGuestMayBook(storeId: string, have: { name?: string | null; phone?: string | null; email?: string | null; note?: string | null }) {
    const s = await this.get(storeId);
    if (!s.allowGuest) throw new ForbiddenException('Please sign in to book. This store does not take guest bookings.');
    const missing: string[] = [];
    const check = (rule: GuestFieldRule, value: string | null | undefined, label: string) => { if (rule === 'required' && !String(value ?? '').trim()) missing.push(label); };
    check(s.guestName, have.name && have.name !== 'Guest' ? have.name : '', 'your name');
    check(s.guestPhone, have.phone, 'your phone number');
    check('required', have.email, 'your email');
    if (missing.length) throw new BadRequestException(`Please add ${missing.join(', ')} to book.`);
  }
}
