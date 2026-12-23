/* eslint-disable prettier/prettier */
import { Injectable, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { computeAvailableSlots, AvailableSlot } from './utils/slot-calculator.util';
import { zonedLocalToUtc } from './utils/zoned-time.util';
import { resolveStoreTimeZone } from '../common/store-timezone.util';
import { ServiceProvider, ServiceProviderDocument } from './schemas/service-provider.schema';
import { BookingSettingsService } from './booking-settings.service';
import { BookingGoogleCalendarService } from './booking-google-calendar.service';

import { pickLeastBusy } from './utils/staff-assign.util';
export type SlotWithProviders = AvailableSlot & { providerIds: string[]; resourceIds?: string[] };

const toMin = (t: string) => { const [h, m] = String(t).split(':').map((n) => parseInt(n, 10)); return h * 60 + m; };
/** Two appointments on the same day overlap when each starts before the other ends. */
export const timesOverlap = (aStart: string, aEnd: string, bStart: string, bEnd: string) => toMin(aStart) < toMin(bEnd) && toMin(bStart) < toMin(aEnd);

export interface SlotOptions {
  /** Only this staff member's times. */
  providerId?: string | null;
  /** A booking that is being moved: it must not block its own old time. */
  excludeBookingId?: string;
  /** Seller actions ignore "book at least N hours ahead" and the advance limit (past times are still refused). */
  skipNotice?: boolean;
  /** How many people the booking covers (a class): only times with that many free places are returned. */
  partySize?: number;
}

/**
 * ONE place that answers "which times can be booked for this service on this day?": the service's (or each staff member's) weekly
 * hours, days off, the gap after each appointment, how far ahead / how late a customer may book, and what is already taken.
 */
@Injectable()
export class BookingSlotsService {
  constructor(
    private readonly db: DatabaseService,
    @InjectModel(ServiceProvider.name) private readonly providerModel: Model<ServiceProviderDocument>,
    @Optional() private readonly settings?: BookingSettingsService,
    @Optional() private readonly calendar?: BookingGoogleCalendarService,
  ) {}

  private get bookingModel() { return this.db.repositories.bookingModel; }
  private get availabilityModel() { return this.db.repositories.serviceAvailabilityModel; }
  private get storeModel() { return this.db.repositories.storeModel; }

  async providersOf(service: any): Promise<any[]> {
    return this.providerModel.find({ storeId: String(service.storeId), serviceIds: String(service._id), status: 'active', isDelete: false }).sort({ name: 1 }).lean();
  }

  /** What a customer may see about the staff of a service: name and photo only. */
  async publicProviders(service: any): Promise<{ _id: string; name: string; image: string | null }[]> {
    return (await this.providersOf(service)).map((p: any) => ({ _id: String(p._id), name: p.name, image: p.image ?? null }));
  }

  /** Commission percent of each staff member (for the earnings report). */
  async providerCommissions(ids: string[]): Promise<Record<string, number>> {
    const clean = [...new Set(ids.filter(Boolean))];
    if (!clean.length) return {};
    const rows = await this.providerModel.find({ _id: { $in: clean } }).select('commissionPercent').lean();
    return Object.fromEntries(rows.map((p: any) => [String(p._id), Number(p.commissionPercent) || 0]));
  }

  async providerNames(ids: string[]): Promise<Record<string, string>> {
    const clean = [...new Set(ids.filter(Boolean))];
    if (!clean.length) return {};
    const rows = await this.providerModel.find({ _id: { $in: clean } }).select('name').lean();
    return Object.fromEntries(rows.map((p: any) => [String(p._id), p.name]));
  }

  async slots(service: any, date: Date, opts: SlotOptions = {}): Promise<SlotWithProviders[]> {
    const dateStr = date.toISOString().slice(0, 10);
    // A store-wide holiday closes every service and every staff member for that day.
    if (this.settings && await this.settings.isClosed(String(service.storeId), dateStr)) return [];
    const dayStart = new Date(`${dateStr}T00:00:00.000Z`);
    const dayEnd = new Date(`${dateStr}T23:59:59.999Z`);
    const duration = Number(service.durationMinutes);
    const capacity = Number(service.capacityPerSlot) || 1;
    // Travel time only applies to visit-only services (the person always goes to the customer).
    const visitOnly = Array.isArray(service.locationTypes) && service.locationTypes.length > 0 && service.locationTypes.every((l: string) => l === 'customer_address');
    const buffer = (Number(service.bufferMinutes) || 0) + (visitOnly ? (Number(service.travelMinutes) || 0) : 0);
    const party = Math.max(1, opts.partySize || 1);

    const filter: any = { serviceId: String(service._id), date: { $gte: dayStart, $lte: dayEnd }, status: { $in: ['pending_payment', 'confirmed'] } };
    if (opts.excludeBookingId) filter._id = { $ne: opts.excludeBookingId };
    const existing: any[] = await this.bookingModel.find(filter).select('startTime providerId providerIds partySize').lean();

    const merged = new Map<string, SlotWithProviders>();
    const providers = await this.providersOf(service);
    if (!providers.length) {
      const availability = await this.availabilityModel.findOne({ serviceId: String(service._id) }).lean();
      for (const s of computeAvailableSlots(availability as any, duration, capacity, dayStart, existing, buffer)) if (s.spotsLeft >= party) merged.set(s.startTime, { ...s, providerIds: [] });
    } else {
      const chosen = opts.providerId ? providers.filter((p: any) => String(p._id) === String(opts.providerId)) : providers;
      for (const p of chosen) {
        const mine = existing.filter((b) => String(b.providerId ?? '') === String(p._id) || (b.providerIds ?? []).map(String).includes(String(p._id)));
        const found = computeAvailableSlots({ weeklyRules: p.weeklyRules ?? [], exceptions: p.exceptions ?? [] }, duration, capacity, dayStart, mine, buffer);
        for (const s of found.filter((x) => x.spotsLeft >= party)) {
          const cur = merged.get(s.startTime);
          if (cur) { cur.spotsLeft += s.spotsLeft; cur.providerIds.push(String(p._id)); }
          else merged.set(s.startTime, { ...s, providerIds: [String(p._id)] });
        }
      }
    }

    let list = [...merged.values()].sort((a, b) => a.startTime.localeCompare(b.startTime));
    if (!list.length) return list;

    // The same person / room is also taken by appointments of OTHER services (and rooms by this one too), which the per-service
    // count above cannot see. A class (same service, same start) may share its room, so that case is not a clash.
    const resourceIds: string[] = Array.isArray(service.resourceIds) ? service.resourceIds.map(String) : [];
    const hasStaff = providers.length > 0;
    if (hasStaff || resourceIds.length) {
      const dayFilter: any = { storeId: String(service.storeId), date: { $gte: dayStart, $lte: dayEnd }, status: { $in: ['pending_payment', 'confirmed'] } };
      if (opts.excludeBookingId) dayFilter._id = { $ne: opts.excludeBookingId };
      const day: any[] = await this.bookingModel.find(dayFilter).select('serviceId startTime endTime providerId providerIds resourceId').lean();
      const sid = String(service._id);
      const clash = (b: any, s: AvailableSlot, sameServiceShares: boolean) => timesOverlap(b.startTime, b.endTime, s.startTime, s.endTime) && !(sameServiceShares && String(b.serviceId) === sid && b.startTime === s.startTime);
      list = list.flatMap((s) => {
        let providerIds = s.providerIds;
        if (hasStaff) {
          providerIds = providerIds.filter((pid) => !day.some((b) => (String(b.providerId ?? '') === pid || (b.providerIds ?? []).map(String).includes(pid)) && String(b.serviceId) !== sid && clash(b, s, false)));
          // A service that needs several people at once is only offered when enough of them are free.
          if (providerIds.length < Math.max(1, Number(service.providersPerBooking) || 1)) return [];
        }
        if (resourceIds.length) {
          const free = resourceIds.filter((rid) => !day.some((b) => String(b.resourceId ?? '') === rid && clash(b, s, capacity > 1)));
          if (!free.length) return [];
          return [{ ...s, providerIds, resourceIds: free }];
        }
        return [{ ...s, providerIds }];
      });
      if (!list.length) return list;
    }

    const store: any = await this.storeModel.findById(service.storeId).select('timezone country').lean();
    const tz = resolveStoreTimeZone(store);
    const now = Date.now();
    const earliest = now + (opts.skipNotice ? 0 : (Number(service.minNoticeHours) || 0) * 3_600_000);
    const latest = opts.skipNotice ? Infinity : now + (Number(service.maxAdvanceDays) || 90) * 86_400_000;
    list = list.filter((s) => {
      const at = zonedLocalToUtc(dateStr, s.startTime, tz).getTime();
      return at > earliest && at <= latest;
    });
    // Busy in the seller's Google Calendar: not offered to customers (the seller booking someone by hand may still override it).
    if (this.calendar && !opts.skipNotice && list.length) {
      const busy = await this.calendar.busyRanges(String(service.storeId), dateStr, tz);
      if (busy.length) {
        const len = duration * 60_000;
        list = list.filter((s) => {
          const at = zonedLocalToUtc(dateStr, s.startTime, tz).getTime();
          return !busy.some(([bs, be]) => at < be && at + len > bs);
        });
      }
    }
    // A group class shows how many seats are left; a one-to-one service never does.
    if (capacity > 1) list = list.map((s) => ({ ...s, capacity }));
    return list;
  }

  /** Of these free people, the one with the fewest upcoming bookings (ties: the one whose last booking was longest ago). */
  private async leastBusy(ids: string[], storeId: string): Promise<string> {
    const from = new Date();
    const rows: any[] = await this.bookingModel.find({ storeId, status: { $in: ['pending_payment', 'confirmed'] }, date: { $gte: from, $lte: new Date(from.getTime() + 60 * 86_400_000) }, $or: [{ providerId: { $in: ids } }, { providerIds: { $in: ids } }] }).select('providerId providerIds createdAt').limit(5000).lean();
    return pickLeastBusy(ids, rows);
  }

  /** The slot starting at `startTime`, with the staff member who will take it (the preferred one when free, else the first free). */
  async findSlot(service: any, date: Date, startTime: string, opts: SlotOptions & { preferProviderId?: string | null } = {}): Promise<(SlotWithProviders & { providerId: string | null; resourceId?: string | null }) | null> {
    const slot = (await this.slots(service, date, opts)).find((s) => s.startTime === startTime);
    if (!slot) return null;
    const prefer = opts.preferProviderId && slot.providerIds.includes(String(opts.preferProviderId)) ? String(opts.preferProviderId) : null;
    const need = Math.max(1, Number(service.providersPerBooking) || 1);
    // Who takes it: the preferred person when free; with round robin the least busy one; else the first free. A crew takes the next free people too.
    let first: string | null = null;
    if (slot.providerIds.length) first = prefer ?? (service.assignment === 'round_robin' && slot.providerIds.length > 1 ? await this.leastBusy(slot.providerIds, String(service.storeId)) : slot.providerIds[0]);
    const crew = first ? [first, ...slot.providerIds.filter((id) => id !== first)].slice(0, need) : [];
    return { ...slot, providerId: first, providerIdsChosen: need > 1 ? crew : [], resourceId: slot.resourceIds?.length ? slot.resourceIds[0] : null } as any;
  }
}
