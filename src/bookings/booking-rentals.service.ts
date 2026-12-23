/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { signBookingManageToken } from '../common/booking-manage-token.util';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { BookingMailerService } from './booking-mailer.service';
import { dayOf, freeForPeriod, freePerDay, peakUsed, rentalDays, rentalPrice, rentalSettingsOf } from './utils/rental.util';

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const LIVE = ['pending_payment', 'confirmed'];

/**
 * Rentals: a customer takes an item (a camera, a car, a dress) for several days. Availability is counted per day against the number of items
 * the seller owns; the price is days x daily price x items; a refundable deposit is recorded and the seller marks it returned. Payment itself
 * stays between the two of them (like every pay-at-the-appointment booking).
 */
@Injectable()
export class BookingRentalsService {
  private readonly logger = new Logger(BookingRentalsService.name);
  constructor(
    private readonly db: DatabaseService,
    @Optional() private readonly mailer?: BookingMailerService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private async rentalService(storeId: string, serviceId: string) {
    if (!/^[a-f0-9]{24}$/i.test(String(serviceId))) throw new NotFoundException('Service not found');
    const s: any = await this.db.repositories.bookableServiceModel.findOne({ _id: serviceId, storeId, status: 'active', isDelete: false }).lean();
    if (!s || s.bookingMode !== 'rental') throw new NotFoundException('Service not found');
    return s;
  }

  private busyBookings(serviceId: string, start: Date, end: Date, olderThan?: any) {
    const q: any = { serviceId, status: { $in: LIVE }, date: { $lt: end }, rentalEnd: { $gt: start } };
    if (olderThan) q._id = { $lte: olderThan };
    return this.db.repositories.bookingModel.find(q).select('date rentalEnd rentalUnits').lean();
  }

  /** Free items per day for the calendar the customer sees (up to 120 days). */
  async availability(storeId: string, serviceId: string, from: string, to: string) {
    const s = await this.rentalService(storeId, serviceId);
    const start = dayOf(from); const end = dayOf(to);
    if (!start || !end || end <= start) throw new BadRequestException('Pick a start day and a later end day.');
    if (rentalDays(start, end) > 120) throw new BadRequestException('Look at 120 days at most.');
    const set = rentalSettingsOf(s);
    const days = freePerDay(await this.busyBookings(serviceId, start, end), start, end, set.units);
    return { success: true, data: { days, units: set.units, minDays: set.minDays, maxDays: set.maxDays, pricePerDay: set.pricePerDay, deposit: set.deposit, currency: s.currency } };
  }

  /** Price and availability for one choice, without booking. */
  async quote(storeId: string, serviceId: string, from: string, to: string, qty: number) {
    const s = await this.rentalService(storeId, serviceId);
    const { start, end, days, set, quantity, free } = await this.check(s, serviceId, from, to, qty);
    const p = rentalPrice(days, quantity, set);
    return { success: true, data: { days, quantity, free, subtotal: p.subtotal, deposit: p.deposit, currency: s.currency, start, end } };
  }

  private async check(s: any, serviceId: string, from: string, to: string, qty: number) {
    const start = dayOf(from); const end = dayOf(to);
    if (!start || !end) throw new BadRequestException('Pick the day you take it and the day you bring it back.');
    const set = rentalSettingsOf(s);
    const days = rentalDays(start, end);
    if (days < set.minDays) throw new BadRequestException('The minimum rental is ' + set.minDays + ' day' + (set.minDays > 1 ? 's' : '') + '.');
    if (days > set.maxDays) throw new BadRequestException('The maximum rental is ' + set.maxDays + ' days.');
    if (start.getTime() < dayOf(new Date())!.getTime()) throw new BadRequestException('That start day has passed.');
    const quantity = Math.floor(Number(qty) || 1);
    if (quantity < 1 || quantity > set.units) throw new BadRequestException('You can take 1 to ' + set.units + ' at a time.');
    const free = freeForPeriod(freePerDay(await this.busyBookings(serviceId, start, end), start, end, set.units));
    if (quantity > free) throw new ConflictException(free ? 'Only ' + free + ' left for those days.' : 'Nothing is free for those days. Try other days.');
    return { start, end, days, set, quantity, free };
  }

  /** The customer rents. Works for a guest (name + email + phone); the answer carries the private manage link token. */
  async book(storeId: string, serviceId: string, body: any) {
    const s = await this.rentalService(storeId, serviceId);
    const name = clean(body?.customerName, 100);
    const email = clean(body?.customerEmail, 200).toLowerCase();
    const phone = clean(body?.customerPhone, 30);
    if (!name) throw new BadRequestException('Enter your name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BadRequestException('Enter a valid email.');
    if (phone.replace(/\D/g, '').length < 6) throw new BadRequestException('Enter a phone number the store can call.');
    const { start, end, days, set, quantity } = await this.check(s, serviceId, body?.from, body?.to, body?.quantity);
    const p = rentalPrice(days, quantity, set);
    const open = await this.db.repositories.bookingModel.countDocuments({ storeId, customerEmail: email, status: { $in: LIVE }, rentalEnd: { $gt: new Date() } });
    if (open >= 10) throw new ConflictException('You already have several rentals with this store.');
    const booking: any = await this.db.repositories.bookingModel.create({
      serviceId, sellerId: s.sellerId, storeId, buyerId: 'walkin:' + randomBytes(6).toString('hex'), date: start, rentalEnd: end, rentalDays: days, rentalUnits: quantity,
      startTime: '10:00', endTime: '10:00', locationType: s.locationTypes?.[0] ?? 'in_person', price: p.subtotal, currency: s.currency, paymentProvider: 'pay_later', status: 'confirmed',
      deposit: p.deposit, depositStatus: p.deposit > 0 ? 'due' : 'none', buyerNote: clean(body?.note, 500) || null, partySize: 1, customerName: name, customerEmail: email, customerPhone: phone,
      amountPaid: 0, balanceDue: p.subtotal, hasSensitive: false,
    });
    // Two customers booking the last item at the same moment: the later one is undone (the booking is only kept if the period is still within capacity).
    // Only bookings made before this one (smaller id, itself included) count, so of two racing bookings just the later one is undone.
    const used = peakUsed(await this.busyBookings(serviceId, start, end, booking._id), start, end);
    if (used > set.units) { await this.db.repositories.bookingModel.deleteOne({ _id: booking._id }); throw new ConflictException('Someone just took the last item. Try other days.'); }
    void this.mailer?.send('booking_confirmed', booking, s);
    void this.tellSeller(s, booking, name);
    return { success: true, data: { bookingId: String(booking._id), manageToken: signBookingManageToken(String(booking._id)), days, subtotal: p.subtotal, deposit: p.deposit, currency: s.currency } };
  }

  /** The seller records the deposit: taken, then returned (or kept, with a reason). */
  async setDeposit(sellerId: string, storeId: string, id: string, status: string) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    if (!['due', 'held', 'returned', 'kept'].includes(status)) throw new BadRequestException('Unknown deposit step.');
    const r = await this.db.repositories.bookingModel.updateOne({ _id: id, storeId, rentalEnd: { $ne: null }, deposit: { $gt: 0 } }, { $set: { depositStatus: status } });
    if (!r.matchedCount) throw new NotFoundException('Rental not found, or it has no deposit.');
    return { success: true };
  }

  private async tellSeller(s: any, b: any, name: string) {
    try {
      await this.notifications?.notify({ recipientId: String(s.sellerId), recipientRole: 'seller', storeId: String(b.storeId), type: NOTIFICATION_TYPES.BOOKING_CHANGED, title: 'New rental', body: name + ' rented ' + s.name + ' for ' + b.rentalDays + ' day(s).', data: { storeId: String(b.storeId), bookingId: String(b._id) } } as any);
    } catch (e: any) { this.logger.warn('Rental note failed: ' + e?.message); }
  }
}
