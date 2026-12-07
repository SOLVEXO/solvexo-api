/* eslint-disable prettier/prettier */
import { Injectable, Logger, Optional, NotFoundException, BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { DatabaseService } from '../database/databaseservice';
import { PaymentGatewayService } from '../subscriptions/payment-gateway/payment-gateway.service';
import { FinanceService } from '../finance/finance.service';
import { NotificationsService } from '../notifications/notifications.service';
import { BookingMailerService } from './booking-mailer.service';
import { BookingSlotsService } from './booking-slots.service';
import { verifyBookingManageToken } from '../common/booking-manage-token.util';
import { zonedLocalToUtc, reminderDueAt } from './utils/zoned-time.util';
import { resolveStoreTimeZone } from '../common/store-timezone.util';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { StripeConnectService } from '../stripe-connect/stripe-connect.service';
import { CommissionRulesService } from '../commission-rules/commission-rules.service';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { computeAvailableSlots } from './utils/slot-calculator.util';
import { BookAppointmentDto } from './dto/book-appointment.dto';
import { RescheduleBookingDto } from './dto/reschedule-booking.dto';

/**
 * Booking lifecycle: book / purchasePackage / cancel / reschedule / confirm /
 * complete / seller-cancel / list / dashboard / my-bookings / my-packages.
 * Catalog CRUD (services/availability/packages) lives in
 * `BookableServicesService` — split purely to keep each file a manageable
 * size (mirrors how Subscriptions splits plans from subscribers).
 */
@Injectable()
export class BookingsService {
  private readonly logger = new Logger(BookingsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly gateway: PaymentGatewayService,
    private readonly financeService: FinanceService,
    private readonly notificationsService: NotificationsService,
    private readonly stripeConnectService: StripeConnectService,
    private readonly commissionRulesService: CommissionRulesService,
    @Optional() private readonly mailer?: BookingMailerService,
    @Optional() private readonly slots?: BookingSlotsService,
  ) {}

  /**
   * Buyer payments for appointments/packages go straight to the seller's own connected Stripe
   * account (destination charge) — never to the platform account, and never through the platform
   * ledger. A store with no card provider can't sell bookable services online. Resolved BEFORE any
   * local row is created so a refusal leaves nothing behind. Returns null only when the gateway
   * isn't Stripe-driven (the dev "manual" provider), which keeps the legacy ledger path.
   */
  private async resolveConnectForCharge(storeId: string, amountUSD: number): Promise<{ connectAccountId: string; applicationFeeAmountCents: number } | null> {
    if (!this.gateway.isProviderDrivenBilling) return null;
    const connectAccountId = await this.stripeConnectService.getEligibleConnectAccountForStore(String(storeId));
    if (!connectAccountId) {
      throw new BadRequestException("This store hasn't set up online card payments yet, so it can't take paid bookings right now.");
    }
    const applicationFeeAmountCents = await this.commissionRulesService.cardApplicationFeeCents(String(storeId), Math.round(amountUSD * 100));
    return { connectAccountId, applicationFeeAmountCents };
  }

  // ── Shorthand getters ────────────────────────────────────────────────────
  private get bookingModel()      { return this.db.repositories.bookingModel; }
  private get serviceModel()      { return this.db.repositories.bookableServiceModel; }
  private get availabilityModel() { return this.db.repositories.serviceAvailabilityModel; }
  private get packageModel()      { return this.db.repositories.servicePackageModel; }
  private get purchaseModel()     { return this.db.repositories.packagePurchaseModel; }
  private get storeModel()        { return this.db.repositories.storeModel; }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private round(n: number) { return Math.round(n * 100) / 100; }

  private async verifyStoreOwnership(sellerId: string, storeId: string) {
    return verifyStoreOwnershipOrForbidden(this.storeModel, storeId, sellerId);
  }

  /** Same "lazily create the provider customer" pattern SubscriptionsService.subscribe() uses. Returns null for the manual provider (it doesn't need one). */
  private async ensureProviderCustomerId(buyerId: string): Promise<string | null> {
    if (this.gateway.providerName !== 'stripe') return null;

    const user = await this.db.repositories.userModel.findById(buyerId);
    if (!user) throw new NotFoundException('Buyer account not found');

    if (!user.stripeCustomerId) {
      const { providerCustomerId } = await this.gateway.getOrCreateCustomer(buyerId, user.email, user.name ?? '');
      user.stripeCustomerId = providerCustomerId;
      await user.save();
    }
    return user.stripeCustomerId;
  }

  private dayBounds(date: Date): { dayStart: Date; dayEnd: Date } {
    const dayStart = new Date(date); dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(date); dayEnd.setHours(23, 59, 59, 999);
    return { dayStart, dayEnd };
  }

  private async findAvailableSlot(serviceId: string, durationMinutes: number, capacityPerSlot: number, date: Date, startTime: string, excludeBookingId?: string) {
    const availability = await this.availabilityModel.findOne({ serviceId }).lean();
    const { dayStart, dayEnd } = this.dayBounds(date);

    const filter: any = { serviceId, date: { $gte: dayStart, $lte: dayEnd }, status: { $in: ['pending_payment', 'confirmed'] } };
    if (excludeBookingId) filter._id = { $ne: excludeBookingId };

    const existingBookings = await this.bookingModel.find(filter).select('startTime').lean();
    const slots = computeAvailableSlots(availability as any, durationMinutes, capacityPerSlot, date, existingBookings as any);
    return slots.find((s) => s.startTime === startTime) ?? null;
  }

  /** The free slot at `startTime` (with the staff member who takes it). Falls back to the plain service hours when the slots engine is not wired (unit tests). */
  private async pickSlot(service: any, date: Date, startTime: string, opts: { providerId?: string | null; excludeBookingId?: string; preferProviderId?: string | null; skipNotice?: boolean } = {}): Promise<any> {
    if (this.slots) return this.slots.findSlot(service, date, startTime, opts);
    const s = await this.findAvailableSlot(String(service._id), service.durationMinutes, service.capacityPerSlot, date, startTime, opts.excludeBookingId);
    return s ? { ...s, providerIds: [], providerId: null } : null;
  }

  private assertWithinCancellationWindow(booking: any, cancellationWindowHours: number) {
    const [h, m] = booking.startTime.split(':').map((n: string) => parseInt(n, 10));
    const bookingDateTime = new Date(booking.date);
    bookingDateTime.setHours(h, m, 0, 0);
    const hoursUntil = (bookingDateTime.getTime() - Date.now()) / (1000 * 60 * 60);
    if (hoursUntil < cancellationWindowHours) {
      throw new BadRequestException(`This must be done at least ${cancellationWindowHours} hour(s) before the appointment`);
    }
  }

  /** Shared cancel-state transition — releases a redeemed package session back to the purchase, if any. No real-money refund is issued (matches this codebase's existing "no live Stripe charge-refund flow in the app path" limitation — see CLAUDE.md). */
  private async releaseBookingSlot(booking: any, status: string, reason?: string) {
    booking.status = status;
    booking.cancellationReason = reason ?? null;
    await booking.save();

    if (booking.packagePurchaseId) {
      const purchase = await this.purchaseModel.findById(booking.packagePurchaseId);
      if (purchase && purchase.status !== 'cancelled') {
        purchase.sessionsRemaining = Math.min(purchase.sessionsTotal, purchase.sessionsRemaining + 1);
        if (purchase.status === 'fully_used' && purchase.sessionsRemaining > 0) purchase.status = 'active';
        await purchase.save();
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // BUYER — BOOK / PURCHASE PACKAGE
  // ═══════════════════════════════════════════════════════════════════════════

  async book(buyerId: string, dto: BookAppointmentDto, idempotencyKey?: string, storeId?: string) {
    const service = await this.serviceModel.findOne({ _id: dto.serviceId, status: 'active', isDelete: false });
    if (!service) throw new NotFoundException('Service not found or inactive');
    if (storeId && String(service.storeId) !== storeId) {
      throw new ForbiddenException("This service does not belong to this app's store");
    }

    const store = await this.storeModel.findById(service.storeId);
    if (!store || store.isDelete || store.status !== 'active') {
      throw new BadRequestException('This store is not currently accepting bookings');
    }

    const date = new Date(dto.date);
    if (isNaN(date.getTime())) throw new BadRequestException('Invalid date');

    const locationType = dto.locationType ?? service.locationTypes[0];
    if (!locationType || !service.locationTypes.includes(locationType)) {
      throw new BadRequestException(`This service does not support location type "${locationType}"`);
    }
    if (locationType === 'customer_address' && !dto.serviceAddress) {
      throw new BadRequestException('serviceAddress is required when booking a "customer_address" appointment');
    }

    const slot = await this.pickSlot(service, date, dto.startTime, { providerId: dto.providerId || null });
    if (!slot) throw new BadRequestException('This time slot is not available');

    // ── Redeem against a purchased package instead of charging ──────────────
    let packagePurchase: any = null;
    let price = service.price;
    if (dto.packagePurchaseId) {
      packagePurchase = await this.purchaseModel.findOne({ _id: dto.packagePurchaseId, buyerId, serviceId: dto.serviceId });
      if (!packagePurchase) throw new NotFoundException('Package purchase not found for this service');
      if (packagePurchase.status !== 'active') throw new BadRequestException(`This package is "${packagePurchase.status}" and cannot be redeemed`);
      if (packagePurchase.expiresAt.getTime() < Date.now()) throw new BadRequestException('This package has expired');
      if (packagePurchase.sessionsRemaining <= 0) throw new BadRequestException('No sessions remaining on this package');
      price = 0;
    }

    // "Pay at the appointment": no card, no Connect account needed. The seller collects the price themselves.
    const payLater = !dto.packagePurchaseId && (service as any).paymentMode === 'pay_later';
    if (!payLater && !dto.packagePurchaseId) await this.assertNotGuestForCard(buyerId);
    // A deposit: only part of the price is charged now by card, the rest is collected at the appointment.
    const depositPct = !dto.packagePurchaseId && !payLater ? Math.min(90, Math.max(0, Number((service as any).depositPercent) || 0)) : 0;
    const chargeNow = depositPct > 0 ? this.round(price * depositPct / 100) : price;
    const connectRoute = dto.packagePurchaseId || payLater ? null : await this.resolveConnectForCharge(String(service.storeId), chargeNow);

    let booking: any;
    try {
      booking = await this.bookingModel.create({
        serviceId: dto.serviceId,
        packagePurchaseId: dto.packagePurchaseId ?? null,
        sellerId: service.sellerId,
        storeId: service.storeId,
        buyerId,
        date,
        startTime: dto.startTime,
        endTime: slot.endTime,
        locationType,
        serviceAddress: dto.serviceAddress ?? null,
        meetingLink: null,
        price,
        currency: service.currency,
        paymentProvider: dto.packagePurchaseId ? null : payLater ? 'pay_later' : this.gateway.providerName,
        status: payLater ? 'confirmed' : 'pending_payment',
        buyerNote: dto.buyerNote ?? null,
        providerId: slot.providerId ?? null,
        amountPaid: 0,
        balanceDue: payLater ? price : this.round(price - chargeNow),
      });
    } catch (err: any) {
      if (err?.code === 11000) throw new ConflictException('You already have a booking for this time slot');
      throw err;
    }

    const notifyConfirmed = () => this.notificationsService.notify({
      recipientId: buyerId,
      recipientRole: 'user',
      type: NOTIFICATION_TYPES.BOOKING_CONFIRMED,
      title: 'Booking confirmed',
      body: `Your booking for "${service.name}" on ${date.toDateString()} at ${dto.startTime} is confirmed.`,
      data: { bookingId: String(booking._id) },
    }).catch(() => {});
    const confirmedMail = () => this.mailer?.send('booking_confirmed', booking, service as any);

    // ── Pay later — already confirmed above, nothing to charge and nothing for the ledger ──
    if (payLater) {
      await notifyConfirmed();
      void confirmedMail();
      return { success: true, data: { booking } };
    }

    // ── Package redemption path — no charge, no finance ledger entry ────────
    if (dto.packagePurchaseId) {
      packagePurchase.sessionsRemaining -= 1;
      if (packagePurchase.sessionsRemaining <= 0) packagePurchase.status = 'fully_used';
      await packagePurchase.save();

      booking.status = 'confirmed';
      await booking.save();

      await notifyConfirmed();
      void confirmedMail();
      return { success: true, data: { booking } };
    }

    // ── Direct charge path ───────────────────────────────────────────────────
    const providerCustomerId = await this.ensureProviderCustomerId(buyerId);
    const charge = await this.gateway.chargeOneTime(String(booking._id), chargeNow, { providerCustomerId, idempotencyKey, ...(connectRoute ?? {}) });

    if (!charge.success) {
      // Release the slot — a failed charge must not hold a phantom pending booking.
      await this.bookingModel.deleteOne({ _id: booking._id });
      throw new BadRequestException(`Payment failed: ${charge.failureReason ?? 'declined by payment provider'}`);
    }

    booking.status = 'confirmed';
    booking.providerChargeId = charge.providerChargeId;
    booking.amountPaid = chargeNow;
    await booking.save();

    // Connect-settled: the money is already in the seller's own account — a ledger credit would let them withdraw it twice.
    if (!connectRoute) {
      await this.financeService.recordBookingRevenue(
        service.storeId, service.sellerId, chargeNow, String(booking._id), 'booking',
        `Booking revenue — "${service.name}" on ${date.toDateString()}`,
      );
    }

    await notifyConfirmed();
      void confirmedMail();
    return { success: true, data: { booking } };
  }

  async purchasePackage(buyerId: string, packageId: string, idempotencyKey?: string, storeId?: string) {
    await this.assertNotGuestForCard(buyerId);
    const pkg = await this.packageModel.findOne({ _id: packageId, status: 'active' });
    if (!pkg) throw new NotFoundException('Package not found or inactive');
    if (storeId && String(pkg.storeId) !== storeId) {
      throw new ForbiddenException("This package does not belong to this app's store");
    }

    const service = await this.serviceModel.findById(pkg.serviceId);
    if (!service || service.isDelete) throw new NotFoundException('Service not found');

    const connectRoute = await this.resolveConnectForCharge(String(pkg.storeId), pkg.price);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + pkg.validityDays * 24 * 60 * 60 * 1000);

    // Created up front so a failed charge below can simply be deleted — same
    // "create pending, delete on failure" pattern used for direct bookings.
    const purchase = await this.purchaseModel.create({
      packageId: pkg._id.toString(),
      serviceId: pkg.serviceId,
      sellerId: pkg.sellerId,
      storeId: pkg.storeId,
      buyerId,
      sessionsTotal: pkg.sessionsCount,
      sessionsRemaining: pkg.sessionsCount,
      purchasedAt: now,
      expiresAt,
      amountPaid: pkg.price,
      currency: pkg.currency,
      paymentProvider: this.gateway.providerName,
      providerChargeId: null,
      status: 'active',
    });

    const providerCustomerId = await this.ensureProviderCustomerId(buyerId);
    const charge = await this.gateway.chargeOneTime(String(purchase._id), pkg.price, { providerCustomerId, idempotencyKey, ...(connectRoute ?? {}) });

    if (!charge.success) {
      await this.purchaseModel.deleteOne({ _id: purchase._id });
      throw new BadRequestException(`Payment failed: ${charge.failureReason ?? 'declined by payment provider'}`);
    }

    purchase.providerChargeId = charge.providerChargeId;
    await purchase.save();

    if (!connectRoute) {
      await this.financeService.recordBookingRevenue(
        pkg.storeId, pkg.sellerId, pkg.price, String(purchase._id), 'package_purchase',
        `Package purchase revenue — "${pkg.name}"`,
      );
    }

    this.notificationsService.notify({
      recipientId: buyerId,
      recipientRole: 'user',
      type: NOTIFICATION_TYPES.PACKAGE_PURCHASED,
      title: 'Package purchased',
      body: `You purchased "${pkg.name}" (${pkg.sessionsCount} session${pkg.sessionsCount === 1 ? '' : 's'}).`,
      data: { packagePurchaseId: String(purchase._id) },
    }).catch(() => {});

    return { success: true, data: { purchase } };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // BUYER — MY BOOKINGS / MY PACKAGES
  // ═══════════════════════════════════════════════════════════════════════════

  /** A guest (no account) can only book services paid at the appointment: a card charge needs a real customer record. */
  private async assertNotGuestForCard(buyerId: string) {
    const users: any = (this.db.repositories as any).userModel;
    const u = users?.findById ? await users.findById(buyerId).select('isGuest').lean() : null;
    if (u?.isGuest) throw new BadRequestException('Please sign in to pay by card — or choose a service that is paid at the appointment.');
  }

  private async verifyMyBooking(buyerId: string, id: string, storeId?: string) {
    const booking = await this.bookingModel.findOne({
      _id: id,
      buyerId,
      ...(storeId ? { storeId } : {}),
    });
    if (!booking) throw new NotFoundException('Booking not found');
    return booking;
  }

  async listMyBookings(buyerId: string, query: any, storeId?: string) {
    const page  = Math.max(1, parseInt(query.page) || 1);
    const limit = Math.min(100, parseInt(query.limit) || 20);
    const skip  = (page - 1) * limit;

    const filter: any = { buyerId, ...(storeId ? { storeId } : {}) };
    if (query.status) filter.status = query.status;

    const [bookings, total] = await Promise.all([
      this.bookingModel.find(filter).sort({ date: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.bookingModel.countDocuments(filter),
    ]);

    const serviceIds = [...new Set(bookings.map((b: any) => b.serviceId))];
    const services = await this.serviceModel.find({ _id: { $in: serviceIds } }).select('name images storeId').lean();
    const serviceMap = Object.fromEntries(services.map((s: any) => [s._id.toString(), s]));

    const rows = bookings.map((b: any) => ({ ...b, service: serviceMap[b.serviceId] ?? null }));
    return { success: true, data: { pagination: { page, limit, total, pages: Math.ceil(total / limit) }, bookings: rows } };
  }

  async getMyBookingById(buyerId: string, id: string, storeId?: string) {
    const booking = await this.verifyMyBooking(buyerId, id, storeId);
    const service = await this.serviceModel.findById(booking.serviceId).lean();
    return { success: true, data: { ...booking.toObject(), service: service ?? null } };
  }

  async cancelMyBooking(buyerId: string, id: string, reason?: string, storeId?: string) {
    const booking = await this.verifyMyBooking(buyerId, id, storeId);
    if (!['pending_payment', 'confirmed'].includes(booking.status)) {
      throw new BadRequestException(`Cannot cancel a booking with status "${booking.status}"`);
    }

    const service = await this.serviceModel.findById(booking.serviceId).lean();
    if (service) this.assertWithinCancellationWindow(booking, (service as any).cancellationWindowHours ?? 24);

    await this.releaseBookingSlot(booking, 'cancelled_by_buyer', reason);
    return { success: true, message: 'Booking cancelled', data: booking };
  }

  async rescheduleMyBooking(buyerId: string, id: string, dto: RescheduleBookingDto, storeId?: string) {
    const booking = await this.verifyMyBooking(buyerId, id, storeId);
    if (booking.status !== 'confirmed') {
      throw new BadRequestException(`Cannot reschedule a booking with status "${booking.status}"`);
    }

    const service = await this.serviceModel.findById(booking.serviceId);
    if (!service) throw new NotFoundException('Service not found');
    this.assertWithinCancellationWindow(booking, service.cancellationWindowHours ?? 24);

    const date = new Date(dto.date);
    if (isNaN(date.getTime())) throw new BadRequestException('Invalid date');

    const slot = await this.pickSlot(service, date, dto.startTime, { excludeBookingId: String(booking._id), preferProviderId: booking.providerId });
    if (slot) booking.providerId = slot.providerId ?? null;
    if (!slot) throw new BadRequestException('This time slot is not available');

    booking.date = date;
    booking.startTime = dto.startTime;
    booking.endTime = slot.endTime;
    booking.reminderSentAt = null;

    try {
      await booking.save();
    } catch (err: any) {
      if (err?.code === 11000) throw new ConflictException('You already have a booking for this time slot');
      throw err;
    }

    this.notificationsService.notify({
      recipientId: buyerId,
      recipientRole: 'user',
      type: NOTIFICATION_TYPES.BOOKING_RESCHEDULED,
      title: 'Booking rescheduled',
      body: `Your booking for "${service.name}" was moved to ${date.toDateString()} at ${dto.startTime}.`,
      data: { bookingId: String(booking._id) },
    }).catch(() => {});
    void this.mailer?.send('booking_confirmed', booking, service as any);

    return { success: true, message: 'Booking rescheduled', data: booking };
  }

  async listMyPackages(buyerId: string, storeId?: string) {
    const purchases = await this.purchaseModel
      .find({ buyerId, ...(storeId ? { storeId } : {}) })
      .sort({ createdAt: -1 })
      .lean();
    const serviceIds = [...new Set(purchases.map((p: any) => p.serviceId))];
    const services = await this.serviceModel.find({ _id: { $in: serviceIds } }).select('name images').lean();
    const serviceMap = Object.fromEntries(services.map((s: any) => [s._id.toString(), s]));

    const rows = purchases.map((p: any) => ({ ...p, service: serviceMap[p.serviceId] ?? null }));
    return { success: true, data: rows };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SELLER — BOOKINGS (store-scoped)
  // ═══════════════════════════════════════════════════════════════════════════

  private async verifySellerBooking(sellerId: string, storeId: string, id: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const booking = await this.bookingModel.findOne({ _id: id, storeId });
    if (!booking) throw new NotFoundException('Booking not found');
    return booking;
  }

  async listSellerBookings(sellerId: string, storeId: string, query: any) {
    await this.verifyStoreOwnership(sellerId, storeId);

    const page  = Math.max(1, parseInt(query.page) || 1);
    // The calendar asks for a whole week or month at once (from/to), so it may read more rows per call.
    const limit = Math.min(query.from && query.to ? 500 : 100, parseInt(query.limit) || 20);
    const skip  = (page - 1) * limit;

    const filter: any = { storeId };
    if (query.status) filter.status = query.status;
    if (query.serviceId) filter.serviceId = query.serviceId;
    if (query.providerId) filter.providerId = String(query.providerId);
    if (query.from && query.to && /^\d{4}-\d{2}-\d{2}$/.test(String(query.from)) && /^\d{4}-\d{2}-\d{2}$/.test(String(query.to))) {
      filter.date = { $gte: new Date(`${query.from}T00:00:00.000Z`), $lte: new Date(`${query.to}T23:59:59.999Z`) };
    }
    if (query.date) {
      const { dayStart, dayEnd } = this.dayBounds(new Date(query.date));
      filter.date = { $gte: dayStart, $lte: dayEnd };
    }

    const [bookings, total] = await Promise.all([
      this.bookingModel.find(filter).sort({ date: -1, startTime: -1 }).skip(skip).limit(limit).lean(),
      this.bookingModel.countDocuments(filter),
    ]);

    const buyerIds = [...new Set(bookings.map((b: any) => b.buyerId))];
    const buyers = await this.db.repositories.userModel.find({ _id: { $in: buyerIds } }).select('name email profileImage').lean();
    const buyerMap = Object.fromEntries(buyers.map((u: any) => [u._id.toString(), u]));

    const serviceIds = [...new Set(bookings.map((b: any) => b.serviceId))];
    const services = await this.serviceModel.find({ _id: { $in: serviceIds } }).select('name').lean();
    const serviceNames = Object.fromEntries(services.map((sv: any) => [sv._id.toString(), sv.name]));

    const providerNames = this.slots ? await this.slots.providerNames(bookings.map((b: any) => b.providerId)) : {};
    const rows = bookings.map((b: any) => ({ ...b, providerName: b.providerId ? providerNames[b.providerId] ?? null : null, serviceName: serviceNames[b.serviceId] ?? 'Deleted service', buyer: buyerMap[b.buyerId] ?? { name: 'Unknown', email: 'N/A' } }));
    return { success: true, data: { pagination: { page, limit, total, pages: Math.ceil(total / limit) }, bookings: rows } };
  }

  async getSellerBookingById(sellerId: string, storeId: string, id: string) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    const [service, buyer] = await Promise.all([
      this.serviceModel.findById(booking.serviceId).lean(),
      this.db.repositories.userModel.findById(booking.buyerId).select('name email phone profileImage').lean(),
    ]);
    return { success: true, data: { ...booking.toObject(), service: service ?? null, buyer: buyer ?? null } };
  }

  async confirmBooking(sellerId: string, storeId: string, id: string) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    if (booking.status !== 'pending_payment') {
      throw new BadRequestException(`Cannot confirm a booking with status "${booking.status}"`);
    }
    booking.status = 'confirmed';
    await booking.save();
    const svc = await this.serviceModel.findById(booking.serviceId).select('name').lean();
    void this.mailer?.send('booking_confirmed', booking, svc as any);
    return { success: true, message: 'Booking confirmed', data: booking };
  }

  async completeBooking(sellerId: string, storeId: string, id: string) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    if (booking.status !== 'confirmed') {
      throw new BadRequestException(`Cannot complete a booking with status "${booking.status}"`);
    }
    booking.status = 'completed';
    await booking.save();
    return { success: true, message: 'Booking marked completed', data: booking };
  }

  async sellerCancelBooking(sellerId: string, storeId: string, id: string, reason?: string) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    if (!['pending_payment', 'confirmed'].includes(booking.status)) {
      throw new BadRequestException(`Cannot cancel a booking with status "${booking.status}"`);
    }

    await this.releaseBookingSlot(booking, 'cancelled_by_seller', reason);

    this.notificationsService.notify({
      recipientId: booking.buyerId,
      recipientRole: 'user',
      type: NOTIFICATION_TYPES.BOOKING_CANCELLED,
      title: 'Booking cancelled',
      body: `Your booking on ${new Date(booking.date).toDateString()} at ${booking.startTime} was cancelled by the seller${reason ? ` (${reason})` : ''}.`,
      data: { bookingId: String(booking._id) },
    }).catch(() => {});

    return { success: true, message: 'Booking cancelled', data: booking };
  }

  async sellerRescheduleBooking(sellerId: string, storeId: string, id: string, dto: RescheduleBookingDto) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    if (!['pending_payment', 'confirmed'].includes(booking.status)) {
      throw new BadRequestException(`Cannot reschedule a booking with status "${booking.status}"`);
    }

    const service = await this.serviceModel.findById(booking.serviceId);
    if (!service) throw new NotFoundException('Service not found');

    const date = new Date(dto.date);
    if (isNaN(date.getTime())) throw new BadRequestException('Invalid date');

    const slot = await this.pickSlot(service, date, dto.startTime, { excludeBookingId: String(booking._id), preferProviderId: booking.providerId, skipNotice: true });
    if (slot) booking.providerId = slot.providerId ?? null;
    if (!slot) throw new BadRequestException('This time slot is not available');

    booking.date = date;
    booking.startTime = dto.startTime;
    booking.endTime = slot.endTime;
    booking.reminderSentAt = null;
    await booking.save();

    this.notificationsService.notify({
      recipientId: booking.buyerId,
      recipientRole: 'user',
      type: NOTIFICATION_TYPES.BOOKING_RESCHEDULED,
      title: 'Booking rescheduled',
      body: `Your booking was moved to ${date.toDateString()} at ${dto.startTime} by the seller.`,
      data: { bookingId: String(booking._id) },
    }).catch(() => {});
    void this.mailer?.send('booking_confirmed', booking, service as any);

    return { success: true, message: 'Booking rescheduled', data: booking };
  }

  /** The customer did not come. Allowed once the appointment time has passed (also after the automatic "completed"). A used package session stays used. */
  async markNoShow(sellerId: string, storeId: string, id: string) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    if (!['confirmed', 'completed'].includes(booking.status)) {
      throw new BadRequestException(`Cannot mark a booking with status "${booking.status}" as no-show`);
    }
    const store = await this.storeModel.findById(booking.storeId).select('timezone country').lean();
    const startsAt = zonedLocalToUtc(new Date(booking.date).toISOString().slice(0, 10), booking.startTime, resolveStoreTimeZone(store as any));
    if (startsAt.getTime() > Date.now()) throw new BadRequestException('The appointment has not started yet.');
    booking.status = 'no_show';
    await booking.save();
    return { success: true, message: 'Marked as no-show', data: booking };
  }

  /** The seller collected the rest of the price (deposit balance or pay-at-appointment). */
  async markBalancePaid(sellerId: string, storeId: string, id: string) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    if (!['confirmed', 'completed'].includes(booking.status)) throw new BadRequestException(`Cannot do this for a booking with status "${booking.status}"`);
    if (!(booking.balanceDue > 0)) throw new BadRequestException('Nothing is left to collect for this booking.');
    booking.amountPaid = this.round((booking.amountPaid ?? 0) + booking.balanceDue);
    booking.balanceDue = 0;
    await booking.save();
    return { success: true, message: 'Balance marked as paid', data: booking };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // MANAGE LINK — a signed link from the email: see / move / cancel ONE booking without logging in
  // ═══════════════════════════════════════════════════════════════════════════

  private async bookingFromToken(token: string) {
    const id = verifyBookingManageToken(token);
    const booking = id ? await this.bookingModel.findById(id) : null;
    if (!booking) throw new NotFoundException('This link is not valid any more.');
    return booking;
  }

  async manageView(token: string) {
    const booking = await this.bookingFromToken(token);
    const [service, store] = await Promise.all([
      this.serviceModel.findById(booking.serviceId).select('name cancellationWindowHours durationMinutes').lean(),
      this.storeModel.findById(booking.storeId).select('name timezone country').lean(),
    ]);
    const providerName = booking.providerId && this.slots ? (await this.slots.providerNames([booking.providerId]))[booking.providerId] ?? null : null;
    let canChange = ['confirmed', 'pending_payment'].includes(booking.status);
    if (canChange) { try { this.assertWithinCancellationWindow(booking, (service as any)?.cancellationWindowHours ?? 24); } catch { canChange = false; } }
    const b: any = booking.toObject();
    return {
      success: true,
      data: {
        id: String(booking._id), storeId: booking.storeId, serviceId: booking.serviceId, storeName: (store as any)?.name ?? '',
        timeZone: resolveStoreTimeZone(store as any),
        serviceName: (service as any)?.name ?? 'Appointment', durationMinutes: (service as any)?.durationMinutes ?? null, providerName,
        date: b.date, startTime: b.startTime, endTime: b.endTime, status: b.status, locationType: b.locationType,
        meetingLink: b.meetingLink ?? null, price: b.price, currency: b.currency, amountPaid: b.amountPaid ?? 0, balanceDue: b.balanceDue ?? 0,
        cancellationWindowHours: (service as any)?.cancellationWindowHours ?? 24, canChange,
      },
    };
  }

  async manageCancel(token: string, reason?: string) {
    const booking = await this.bookingFromToken(token);
    return this.cancelMyBooking(booking.buyerId, String(booking._id), reason, booking.storeId);
  }

  async manageReschedule(token: string, dto: RescheduleBookingDto) {
    const booking = await this.bookingFromToken(token);
    return this.rescheduleMyBooking(booking.buyerId, String(booking._id), dto, booking.storeId);
  }

  async setMeetingLink(sellerId: string, storeId: string, id: string, meetingLink: string) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    if (booking.locationType !== 'virtual') {
      throw new BadRequestException('A meeting link only applies to "virtual" bookings');
    }
    // Buyers get this link: only a plain https address is accepted (never javascript:, data:, or other schemes).
    let link: string | null = null;
    if (meetingLink !== null && meetingLink !== undefined && meetingLink !== '') {
      if (typeof meetingLink !== 'string' || meetingLink.length > 2000) throw new BadRequestException('Meeting link must be a web address');
      let u: URL;
      try { u = new URL(meetingLink.trim()); } catch { throw new BadRequestException('Meeting link must be a valid web address'); }
      if (u.protocol !== 'https:' || u.username || u.password) throw new BadRequestException('Meeting link must start with https://');
      link = u.toString();
    }
    booking.meetingLink = link;
    await booking.save();
    return { success: true, data: booking };
  }

  async getSellerDashboard(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);

    const now = new Date();
    const { dayStart: todayStart, dayEnd: todayEnd } = this.dayBounds(now);
    const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const [todayCount, upcomingCount, completedThisMonth, cancelledThisMonth, revenueAgg, statusBreakdown] = await Promise.all([
      this.bookingModel.countDocuments({ storeId, date: { $gte: todayStart, $lte: todayEnd }, status: { $in: ['pending_payment', 'confirmed'] } }),
      this.bookingModel.countDocuments({ storeId, date: { $gt: todayEnd }, status: 'confirmed' }),
      this.bookingModel.countDocuments({ storeId, status: 'completed', updatedAt: { $gte: thisMonthStart } }),
      this.bookingModel.countDocuments({ storeId, status: { $in: ['cancelled_by_buyer', 'cancelled_by_seller'] }, updatedAt: { $gte: thisMonthStart } }),
      this.bookingModel.aggregate([
        { $match: { storeId, status: { $in: ['confirmed', 'completed'] }, createdAt: { $gte: thisMonthStart } } },
        { $group: { _id: null, total: { $sum: '$price' } } },
      ]),
      this.bookingModel.aggregate([
        { $match: { storeId } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
    ]);

    return {
      success: true,
      data: {
        todayCount,
        upcomingCount,
        completedThisMonth,
        cancelledThisMonth,
        revenueThisMonthUSD: this.round(revenueAgg[0]?.total ?? 0),
        statusBreakdown: statusBreakdown.map((r: any) => ({ status: r._id, count: r.count })),
      },
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SCHEDULER HOOKS (invoked by SchedulerService's @Cron jobs)
  // ═══════════════════════════════════════════════════════════════════════════

  /** Flips 'confirmed' bookings whose date+endTime has already passed to 'completed'. */
  async completePastBookings(): Promise<{ completed: number }> {
    const now = new Date();
    // Narrowed to date <= now to keep the candidate set small — a booking's
    // endTime is always same-day as `date` in this schema.
    const candidates = await this.bookingModel.find({ status: 'confirmed', date: { $lte: now } }).select('date endTime').lean();

    const idsToComplete: string[] = [];
    for (const b of candidates as any[]) {
      const [h, m] = b.endTime.split(':').map((n: string) => parseInt(n, 10));
      const end = new Date(b.date);
      end.setHours(h, m, 0, 0);
      if (end.getTime() <= now.getTime()) idsToComplete.push(b._id.toString());
    }

    if (idsToComplete.length === 0) return { completed: 0 };
    await this.bookingModel.updateMany({ _id: { $in: idsToComplete } }, { $set: { status: 'completed' } });
    return { completed: idsToComplete.length };
  }

  /** Mirrors expireLoyaltyPoints' daily style — marks past-expiry active package purchases as 'expired'. */
  async expirePackagePurchases(): Promise<{ expired: number }> {
    const result = await this.purchaseModel.updateMany(
      { status: 'active', expiresAt: { $lt: new Date() } },
      { $set: { status: 'expired' } },
    );
    return { expired: result.modifiedCount ?? 0 };
  }

  /** Mirrors sendSubscriptionReminders — notifies buyers with a confirmed booking in the next ~24h, deduped via `reminderSentAt`. */
  /**
   * Reminds customers of confirmed appointments: each service has its own "hours before" (default 24, 0 = off), measured from
   * the real start (the booking date + start time in the STORE's time zone). Runs every 15 minutes; `reminderSentAt` makes it once.
   */
  async sendBookingReminders(): Promise<{ sent: number }> {
    const now = new Date();
    const horizon = new Date(now.getTime() + 73 * 3_600_000);
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));

    const candidates = await this.bookingModel.find({
      status: 'confirmed',
      reminderSentAt: null,
      date: { $gte: dayStart, $lte: horizon },
    }).limit(500).lean();

    const services = new Map<string, any>();
    const zones = new Map<string, string>();
    let sent = 0;
    for (const b of candidates as any[]) {
      let service = services.get(b.serviceId);
      if (!service) {
        // eslint-disable-next-line no-await-in-loop
        service = await this.serviceModel.findById(b.serviceId).select('name reminderHours').lean();
        services.set(b.serviceId, service ?? {});
      }
      const hours = Number(service?.reminderHours ?? 24);
      if (!hours) continue;
      let tz = zones.get(b.storeId);
      if (!tz) {
        // eslint-disable-next-line no-await-in-loop
        const store = await this.storeModel.findById(b.storeId).select('timezone country').lean();
        tz = resolveStoreTimeZone(store as any);
        zones.set(b.storeId, tz);
      }
      const startsAt = zonedLocalToUtc(new Date(b.date).toISOString().slice(0, 10), b.startTime, tz);
      if (startsAt.getTime() <= now.getTime()) continue; // already started: no reminder any more
      if (now.getTime() < reminderDueAt(startsAt, hours).getTime()) continue; // not due yet
      // Claim first so two runs never remind twice.
      // eslint-disable-next-line no-await-in-loop
      const claim = await this.bookingModel.updateOne({ _id: b._id, reminderSentAt: null }, { $set: { reminderSentAt: new Date() } });
      if (!claim.modifiedCount) continue;
      // eslint-disable-next-line no-await-in-loop
      await this.notificationsService.notify({
        recipientId: b.buyerId,
        recipientRole: 'user',
        type: NOTIFICATION_TYPES.BOOKING_REMINDER,
        title: 'Upcoming booking reminder',
        body: `Reminder: your booking for "${service?.name ?? 'your service'}" is on ${new Date(b.date).toDateString()} at ${b.startTime}.`,
        data: { bookingId: b._id.toString() },
      }).catch(() => {});
      void this.mailer?.send('booking_reminder', b, service);
      sent++;
    }

    return { sent };
  }
}
