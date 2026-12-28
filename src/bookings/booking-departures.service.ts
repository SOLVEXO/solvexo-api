/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { ServiceDeparture, ServiceDepartureDocument } from './schemas/service-departure.schema';
import { maskSensitive } from './utils/sensitive-data.util';
import { zonedLocalToUtc } from './utils/zoned-time.util';
import { resolveStoreTimeZone } from '../common/store-timezone.util';

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ACTIVE = ['pending_payment', 'confirmed'];

export interface DepartureInput { date?: string; endDate?: string | null; startTime?: string; capacity?: number; cutoffHours?: number; label?: string; status?: string; price?: number | null; minSeats?: number; decideHoursBefore?: number; guide?: string; vehicle?: string }

/** Day string (YYYY-MM-DD) to the date the bookings use: that day at 00:00 UTC. */
function dayOf(v: unknown, what: string): Date {
  const s = String(v ?? '').slice(0, 10);
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00.000Z`) : new Date(NaN);
  if (isNaN(d.getTime())) throw new BadRequestException(`${what} is not a valid date.`);
  return d;
}

/** The moment a departure starts: its date and clock time are the STORE's local calendar. */
export function departureStart(dep: { date: Date | string; startTime: string }, timeZone = 'UTC'): Date {
  return zonedLocalToUtc(new Date(dep.date).toISOString().slice(0, 10), String(dep.startTime || '00:00'), timeZone);
}

/**
 * Fixed dates with a limited number of seats (trips, classes, multi-day stays). The seller adds the dates, customers book seats.
 * Seats taken are always counted from the live bookings (pending payment + confirmed), so a cancelled booking frees its seats by itself.
 */
@Injectable()
export class BookingDeparturesService {
  constructor(
    private readonly db: DatabaseService,
    @InjectModel(ServiceDeparture.name) private readonly model: Model<ServiceDepartureDocument>,
  ) {}

  private get bookings() { return this.db.repositories.bookingModel; }

  private async timeZoneOf(storeId: unknown): Promise<string> {
    try {
      const store: any = await this.db.repositories.storeModel.findById(storeId).select('timezone country').lean();
      return resolveStoreTimeZone(store);
    } catch {
      return 'UTC'; // no store available (unit tests)
    }
  }

  /** departureId -> seats taken, for the given departures. */
  async seatsTaken(departureIds: string[]): Promise<Record<string, number>> {
    if (!departureIds.length) return {};
    const rows: any[] = await this.bookings.aggregate([
      { $match: { departureId: { $in: departureIds }, status: { $in: ACTIVE } } },
      { $group: { _id: '$departureId', seats: { $sum: { $ifNull: ['$partySize', 1] } } } },
    ]);
    return Object.fromEntries(rows.map((r) => [String(r._id), Number(r.seats) || 0]));
  }

  private async view(deps: any[]) {
    const taken = await this.seatsTaken(deps.map((d) => String(d._id)));
    return deps.map((d) => {
      const seatsTaken = taken[String(d._id)] ?? 0;
      return { ...d, seatsTaken, seatsLeft: Math.max(0, d.capacity - seatsTaken) };
    });
  }

  private async serviceOf(storeId: string, serviceId: string): Promise<any> {
    const s = await this.db.repositories.bookableServiceModel.findOne({ _id: serviceId, storeId, isDelete: false }).select('_id bookingMode').lean();
    if (!s) throw new NotFoundException('Service not found');
    return s;
  }

  // ── seller ─────────────────────────────────────────────────────────────────
  async listForSeller(sellerId: string, storeId: string, serviceId: string) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    await this.serviceOf(storeId, serviceId);
    const deps = await this.model.find({ storeId, serviceId, isDelete: false }).sort({ date: 1, startTime: 1 }).limit(500).lean();
    return { success: true, data: await this.view(deps) };
  }

  /** Everyone on one date, for the guide: who, how many, how much is paid. Contains the people's details, so it is for the store only. */
  async manifest(sellerId: string, storeId: string, serviceId: string, id: string, canSeePrivate = false) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    const dep: any = await this.model.findOne({ _id: id, storeId, serviceId, isDelete: false }).lean();
    if (!dep) throw new NotFoundException('Departure not found');
    const rows: any[] = await this.bookings.find({ departureId: String(dep._id), status: { $in: [...ACTIVE, 'completed'] } }).sort({ createdAt: 1 }).limit(2000).lean();
    // Customers with an account have no name on the booking itself: take it from the account.
    const ids = [...new Set(rows.filter((b) => !b.customerName && /^[a-f0-9]{24}$/i.test(String(b.buyerId))).map((b) => String(b.buyerId)))];
    const users: any[] = ids.length ? await (this.db.repositories as any).userModel.find({ _id: { $in: ids } }).select('name email contactEmail phone').lean() : [];
    const byId = new Map(users.map((u) => [String(u._id), u]));
    return {
      success: true,
      data: {
        departure: { _id: String(dep._id), label: dep.label, date: dep.date, endDate: dep.endDate, startTime: dep.startTime, capacity: dep.capacity, minSeats: dep.minSeats ?? 0, runDecision: dep.runDecision ?? 'pending', guide: dep.guide ?? '', vehicle: dep.vehicle ?? '', status: dep.status },
        bookings: rows.map((b) => ({
          _id: String(b._id), customerName: b.customerName || byId.get(String(b.buyerId))?.name || '', customerPhone: b.customerPhone || byId.get(String(b.buyerId))?.phone || '', customerEmail: b.customerEmail || byId.get(String(b.buyerId))?.contactEmail || byId.get(String(b.buyerId))?.email || '',
          partySize: b.partySize ?? 1, status: b.status, price: b.price ?? 0, amountPaid: b.amountPaid ?? 0, balanceDue: b.balanceDue ?? 0,
          note: b.note ?? '', ...(() => { const m: any = canSeePrivate ? b : maskSensitive(b); return { people: Array.isArray(m.people) ? m.people : [], answers: m.answers ?? {} }; })(),
        })),
      },
    };
  }

  async create(sellerId: string, storeId: string, serviceId: string, dto: DepartureInput) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    await this.serviceOf(storeId, serviceId);
    const fields = this.clean(dto, true);
    const doc = await this.model.create({ storeId, serviceId, ...fields });
    return { success: true, data: (await this.view([doc.toObject()]))[0] };
  }

  async update(sellerId: string, storeId: string, serviceId: string, id: string, dto: DepartureInput) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    const dep: any = await this.model.findOne({ _id: id, storeId, serviceId, isDelete: false });
    if (!dep) throw new NotFoundException('Departure not found');
    const fields = this.clean({ ...dto, ...(dto.minSeats !== undefined && dto.capacity === undefined ? { _capacity: dep.capacity } : {}) } as any, false);
    if (fields.minSeats !== undefined && fields.minSeats > (fields.capacity ?? dep.capacity)) throw new BadRequestException('The minimum travellers cannot be more than the seats.');
    if (fields.capacity !== undefined) {
      const taken = (await this.seatsTaken([String(dep._id)]))[String(dep._id)] ?? 0;
      if (fields.capacity < taken) throw new BadRequestException(`${taken} seat(s) are already booked. The seats cannot be fewer than that.`);
    }
    const nextDate = fields.date ?? dep.date;
    const nextEnd = fields.endDate !== undefined ? fields.endDate : dep.endDate;
    if (nextEnd && nextEnd.getTime() < new Date(nextDate).getTime()) throw new BadRequestException('The last day cannot be before the first day.');
    Object.assign(dep, fields);
    await dep.save();
    return { success: true, data: (await this.view([dep.toObject()]))[0] };
  }

  async remove(sellerId: string, storeId: string, serviceId: string, id: string) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    const dep: any = await this.model.findOne({ _id: id, storeId, serviceId, isDelete: false });
    if (!dep) throw new NotFoundException('Departure not found');
    const taken = (await this.seatsTaken([String(dep._id)]))[String(dep._id)] ?? 0;
    if (taken > 0) throw new BadRequestException(`${taken} seat(s) are booked on this date. Cancel those bookings first, or set the date to Cancelled.`);
    dep.isDelete = true;
    await dep.save();
    return { success: true };
  }

  private clean(dto: DepartureInput, creating: boolean): any {
    const out: any = {};
    if (creating || dto.date !== undefined) out.date = dayOf(dto.date, 'The date');
    if (dto.endDate !== undefined) {
      out.endDate = dto.endDate ? dayOf(dto.endDate, 'The last day') : null;
      const start = out.date ?? null;
      if (out.endDate && start && out.endDate.getTime() < start.getTime()) throw new BadRequestException('The last day cannot be before the first day.');
    }
    if (creating || dto.startTime !== undefined) {
      const t = String(dto.startTime ?? '09:00');
      if (!HHMM.test(t)) throw new BadRequestException('The start time must look like 09:30.');
      out.startTime = t;
    }
    if (creating || dto.capacity !== undefined) {
      const c = Math.floor(Number(dto.capacity));
      if (!(c >= 1) || c > 5000) throw new BadRequestException('Seats must be a number from 1 to 5000.');
      out.capacity = c;
    }
    if (dto.cutoffHours !== undefined) {
      const h = Math.floor(Number(dto.cutoffHours));
      if (!(h >= 0) || h > 8760) throw new BadRequestException('Booking cut-off must be 0 to 8760 hours.');
      out.cutoffHours = h;
    }
    if (dto.price !== undefined) {
      if (dto.price === null || (dto.price as unknown) === '') out.price = null;
      else {
        const p = Number(dto.price);
        if (!Number.isFinite(p) || p < 0 || p > 10_000_000) throw new BadRequestException('The price of a date must be a positive amount.');
        out.price = Math.round(p * 100) / 100;
      }
    }
    if (dto.minSeats !== undefined) {
      const m = Math.floor(Number(dto.minSeats) || 0);
      if (m < 0 || m > 5000) throw new BadRequestException('The minimum travellers must be 0 or more.');
      const cap = out.capacity ?? (dto as any)._capacity;
      if (cap && m > cap) throw new BadRequestException('The minimum travellers cannot be more than the seats.');
      out.minSeats = m;
    }
    if (dto.decideHoursBefore !== undefined) {
      const h = Math.floor(Number(dto.decideHoursBefore));
      if (!(h >= 1) || h > 2160) throw new BadRequestException('Decide the trip 1 to 2160 hours before it starts.');
      out.decideHoursBefore = h;
    }
    if (dto.guide !== undefined) out.guide = String(dto.guide ?? '').trim().slice(0, 80);
    if (dto.vehicle !== undefined) out.vehicle = String(dto.vehicle ?? '').trim().slice(0, 80);
    if (dto.label !== undefined) out.label = String(dto.label ?? '').trim().slice(0, 80);
    if (dto.status !== undefined) {
      if (!['open', 'closed', 'cancelled'].includes(String(dto.status))) throw new BadRequestException('Status must be open, closed or cancelled.');
      out.status = String(dto.status);
    }
    return out;
  }

  // ── public ────────────────────────────────────────────────────────────────
  /** Upcoming dates a customer can still book, with the seats left. */
  async listPublic(storeId: string, serviceId: string) {
    const service: any = await this.db.repositories.bookableServiceModel.findOne({ _id: serviceId, storeId, status: 'active', isDelete: false }).select('_id').lean();
    if (!service) throw new NotFoundException('Service not found');
    const since = new Date(Date.now() - 86_400_000);
    const deps = await this.model.find({ storeId, serviceId, isDelete: false, status: 'open', date: { $gte: since } }).sort({ date: 1, startTime: 1 }).limit(200).lean();
    const now = Date.now();
    const zone = await this.timeZoneOf(storeId);
    const rows = (await this.view(deps)).filter((d) => departureStart(d, zone).getTime() - d.cutoffHours * 3_600_000 > now);
    return { success: true, data: rows.map((d) => ({ _id: String(d._id), label: d.label, date: d.date, endDate: d.endDate, startTime: d.startTime, capacity: d.capacity, seatsLeft: d.seatsLeft, price: d.price ?? null, minSeats: d.minSeats ?? 0, runDecision: d.runDecision ?? 'pending', seatsTaken: d.seatsTaken })) };
  }

  // ── used by a booking ────────────────────────────────────────────────────
  /** Checks that `party` seats can be booked on the departure now, and returns it. Throws a plain message otherwise. */
  async assertBookable(service: any, departureId: unknown, party: number): Promise<any> {
    const id = String(departureId ?? '');
    if (!/^[a-f0-9]{24}$/i.test(id)) throw new BadRequestException('Please choose a date.');
    const dep: any = await this.model.findOne({ _id: id, storeId: String(service.storeId), serviceId: String(service._id), isDelete: false }).lean();
    if (!dep || dep.status !== 'open') throw new BadRequestException('This date is not available any more. Please choose another.');
    if (departureStart(dep, await this.timeZoneOf(service.storeId)).getTime() - dep.cutoffHours * 3_600_000 <= Date.now()) throw new BadRequestException('Booking for this date has closed.');
    const taken = (await this.seatsTaken([id]))[id] ?? 0;
    const left = Math.max(0, dep.capacity - taken);
    if (left < party) throw new BadRequestException(left === 0 ? 'This date is full.' : `Only ${left} seat(s) are left on this date.`);
    return dep;
  }

  /** After the booking is saved: more people than seats means two customers raced. The newer booking gives way. */
  async isOverbooked(departureId: string, bookingId?: string): Promise<boolean> {
    const dep: any = await this.model.findById(departureId).select('capacity').lean();
    if (!dep) return false;
    if (!bookingId) return ((await this.seatsTaken([departureId]))[departureId] ?? 0) > dep.capacity;
    // Only the bookings made before (or as) this one count against it, so when two customers race exactly one keeps the seats.
    const rows: any[] = await this.bookings.aggregate([
      { $match: { departureId, status: { $in: ACTIVE }, _id: { $lte: new Types.ObjectId(bookingId) } } },
      { $group: { _id: null, seats: { $sum: { $ifNull: ['$partySize', 1] } } } },
    ]);
    return (Number(rows[0]?.seats) || 0) > dep.capacity;
  }
}
