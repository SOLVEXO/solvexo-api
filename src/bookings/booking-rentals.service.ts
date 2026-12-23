/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { StripeConnectService } from '../stripe-connect/stripe-connect.service';
import { resolveStoreCountry, stripeConnectCountries } from '../integrations/payment-availability.util';
import { stripeMinorUnitFactor, toStripeAmount } from '../common/stripe-amount.util';
import { storePublicUrl } from '../newsletter/marketing-email.util';
import { BookingsService } from './bookings.service';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { signBookingManageToken, verifyBookingManageToken } from '../common/booking-manage-token.util';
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
    @Optional() private readonly connect?: StripeConnectService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly bookings?: BookingsService,
  ) {}

  private stripeClient(): InstanceType<typeof Stripe> {
    const key = this.config?.get<string>('STRIPE_SECRET_KEY') ?? process.env.STRIPE_SECRET_KEY;
    if (!key) throw new BadRequestException('Card payment is not set up on this server.');
    return new Stripe(key, { apiVersion: '2025-02-24.acacia' as any, typescript: true });
  }

  /** The seller's connected Stripe account when this rental can take a card (the seller chose card payment, the store's country is served, the account is ready); otherwise null. */
  async cardAccount(s: any): Promise<string | null> {
    try {
      if (s.paymentMode !== 'online' || !this.connect) return null;
      // The refund path (shared with every card booking) counts in hundredths, so card rentals are limited to currencies that have them.
      if (stripeMinorUnitFactor(s.currency) !== 100) return null;
      const store: any = await this.db.repositories.storeModel.findOne({ _id: s.storeId, isDelete: false }).select('country baseCurrency').lean();
      const country = store ? resolveStoreCountry(store) : null;
      if (!country || !stripeConnectCountries().includes(country)) return null;
      return (await this.connect.getEligibleConnectAccountForStore(String(s.storeId))) ?? null;
    } catch { return null; }
  }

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
    const cardAvailable = !!(await this.cardAccount(s));
    return { success: true, data: { cardAvailable, days, units: set.units, minDays: set.minDays, maxDays: set.maxDays, pricePerDay: set.pricePerDay, deposit: set.deposit, currency: s.currency } };
  }

  /** Price and availability for one choice, without booking. */
  async quote(storeId: string, serviceId: string, from: string, to: string, qty: number) {
    const s = await this.rentalService(storeId, serviceId);
    const { start, end, days, set, quantity, free } = await this.check(s, serviceId, from, to, qty);
    const p = rentalPrice(days, quantity, set);
    return { success: true, data: { cardAvailable: p.subtotal > 0 && !!(await this.cardAccount(s)), days, quantity, free, subtotal: p.subtotal, deposit: p.deposit, currency: s.currency, start, end } };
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
    const wantsCard = body?.payment === 'card';
    let cardAccount: string | null = null;
    if (wantsCard) {
      cardAccount = await this.cardAccount(s);
      if (!cardAccount) throw new BadRequestException('Card payment is not available for this item. Choose pay at pickup.');
      if (!(p.subtotal > 0)) throw new BadRequestException('There is nothing to pay by card for this rental.');
    }
    const open = await this.db.repositories.bookingModel.countDocuments({ storeId, customerEmail: email, status: { $in: LIVE }, rentalEnd: { $gt: new Date() } });
    if (open >= 10) throw new ConflictException('You already have several rentals with this store.');
    const booking: any = await this.db.repositories.bookingModel.create({
      serviceId, sellerId: s.sellerId, storeId, buyerId: 'walkin:' + randomBytes(6).toString('hex'), date: start, rentalEnd: end, rentalDays: days, rentalUnits: quantity,
      startTime: '10:00', endTime: '10:00', locationType: s.locationTypes?.[0] ?? 'in_person', price: p.subtotal, currency: s.currency, paymentProvider: wantsCard ? 'stripe' : 'pay_later', status: wantsCard ? 'pending_payment' : 'confirmed', holdExpiresAt: wantsCard ? new Date(Date.now() + 35 * 60_000) : null,
      deposit: p.deposit, depositStatus: p.deposit > 0 ? 'due' : 'none', buyerNote: clean(body?.note, 500) || null, partySize: 1, customerName: name, customerEmail: email, customerPhone: phone,
      amountPaid: 0, balanceDue: p.subtotal, hasSensitive: false,
    });
    // Two customers booking the last item at the same moment: the later one is undone (the booking is only kept if the period is still within capacity).
    // Only bookings made before this one (smaller id, itself included) count, so of two racing bookings just the later one is undone.
    const used = peakUsed(await this.busyBookings(serviceId, start, end, booking._id), start, end);
    if (used > set.units) { await this.db.repositories.bookingModel.deleteOne({ _id: booking._id }); throw new ConflictException('Someone just took the last item. Try other days.'); }
    const manageToken = signBookingManageToken(String(booking._id));
    if (wantsCard && cardAccount) {
      try {
        const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId }).select('slug customDomain customDomainStatus name').lean();
        const base = store ? storePublicUrl(store) ?? '' : '';
        if (!base) throw new BadRequestException('This store has no public address yet.');
        const url = base + '/book?manage=' + manageToken;
        const cur = String(s.currency || 'USD');
        const session = await this.stripeClient().checkout.sessions.create({
          mode: 'payment',
          customer_email: email,
          client_reference_id: String(booking._id),
          line_items: [{ quantity: 1, price_data: { currency: cur.toLowerCase(), unit_amount: toStripeAmount(p.subtotal, cur), product_data: { name: (String(s.name || 'Rental') + ' - ' + days + ' day' + (days > 1 ? 's' : '')).slice(0, 250) } } }],
          payment_intent_data: { transfer_data: { destination: cardAccount }, metadata: { purpose: 'booking_rental', bookingId: String(booking._id), storeId: String(storeId) } },
          metadata: { purpose: 'booking_rental', bookingId: String(booking._id), storeId: String(storeId) },
          success_url: url + '&paid=1',
          cancel_url: url,
          expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
        }, { idempotencyKey: 'rental:' + String(booking._id) });
        if (!session.url) throw new BadRequestException('Stripe did not return a payment link.');
        await this.db.repositories.bookingModel.updateOne({ _id: booking._id }, { $set: { rentalSessionId: session.id } });
        return { success: true, data: { bookingId: String(booking._id), manageToken, days, subtotal: p.subtotal, deposit: p.deposit, currency: s.currency, checkoutUrl: session.url } };
      } catch (e: any) {
        await this.db.repositories.bookingModel.deleteOne({ _id: booking._id, status: 'pending_payment' });
        if (e instanceof BadRequestException) throw e;
        this.logger.warn('Rental card session failed: ' + (e?.message ?? e));
        throw new BadRequestException('Card payment could not be started. Please try again or pay at pickup.');
      }
    }
    void this.mailer?.send('booking_confirmed', booking, s);
    void this.tellSeller(s, booking, name);
    return { success: true, data: { bookingId: String(booking._id), manageToken, days, subtotal: p.subtotal, deposit: p.deposit, currency: s.currency } };
  }

  /**
   * Confirms a card rental once Stripe says it is paid. Safe to call any number of times (when the customer comes back, and from the clock):
   * the session is asked from Stripe itself (never trusted from the browser), the amount must match, and the booking is claimed in one atomic update.
   */
  async settleCard(booking: any): Promise<boolean> {
    try {
      if (!booking || booking.status !== 'pending_payment' || booking.paymentProvider !== 'stripe' || !booking.rentalSessionId) return false;
      const session: any = await this.stripeClient().checkout.sessions.retrieve(booking.rentalSessionId);
      if (session.payment_status !== 'paid' || session.metadata?.bookingId !== String(booking._id)) return false;
      if (session.amount_total !== toStripeAmount(booking.price, String(booking.currency || 'USD'))) {
        this.logger.warn('Rental ' + booking._id + ': paid amount does not match the price, left for the seller to check');
        return false;
      }
      const pi = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
      const r = await this.db.repositories.bookingModel.updateOne(
        { _id: booking._id, status: 'pending_payment' },
        { $set: { status: 'confirmed', holdExpiresAt: null, amountPaid: booking.price, balanceDue: 0, providerChargeId: pi, connectRouted: true } },
      );
      if (!r.modifiedCount) return false;
      const fresh: any = await this.db.repositories.bookingModel.findById(booking._id);
      const s: any = await this.db.repositories.bookableServiceModel.findById(booking.serviceId).lean();
      await this.bookings?.recordDirectBookingSale(fresh, Number(booking.price), 'paid', true);
      void this.mailer?.send('booking_confirmed', fresh, s);
      void this.tellSeller(s, fresh, String(booking.customerName ?? ''));
      return true;
    } catch (e: any) {
      this.logger.warn('Rental card check failed: ' + (e?.message ?? e));
      return false;
    }
  }

  /** The customer is back on the page from the manage link: if a card rental is waiting, check it with Stripe. */
  async reconcileByToken(token: string): Promise<void> {
    const id = verifyBookingManageToken(token);
    if (!id || !/^[a-f0-9]{24}$/i.test(id)) return;
    const b: any = await this.db.repositories.bookingModel.findOne({ _id: id, status: 'pending_payment', paymentProvider: 'stripe', rentalSessionId: { $ne: null } });
    if (b) await this.settleCard(b);
  }

  /** From the clock: card rentals whose time to pay ran out are checked once more with Stripe, then given back to the calendar. */
  async expireCardHolds(now: Date = new Date(), limit = 100): Promise<{ confirmed: number; released: number }> {
    const rows: any[] = await this.db.repositories.bookingModel.find({ status: 'pending_payment', paymentProvider: 'stripe', rentalSessionId: { $ne: null }, holdExpiresAt: { $lt: now } }).limit(limit);
    let confirmed = 0; let released = 0;
    for (const b of rows) {
      if (await this.settleCard(b)) { confirmed++; continue; }
      const r = await this.db.repositories.bookingModel.updateOne({ _id: b._id, status: 'pending_payment' }, { $set: { status: 'cancelled_by_seller', cancellationReason: 'Card payment was not completed in time', holdExpiresAt: null } });
      if (r.modifiedCount) released++;
    }
    return { confirmed, released };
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
