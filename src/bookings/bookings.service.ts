/* eslint-disable prettier/prettier */
import { ModuleRef } from '@nestjs/core';
import { WhatsAppSenderService } from '../integrations/whatsapp-sender.service';
import { SmsGatewayService } from '../messaging-channels/sms-gateway.service';
import { UploadService } from '../upload/upload.service';
import { assertIntakeFile, intakeFolder } from './utils/intake-file.util';
import { Injectable, Logger, Optional, NotFoundException, BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { DatabaseService } from '../database/databaseservice';
import { PaymentGatewayService } from '../subscriptions/payment-gateway/payment-gateway.service';
import { FinanceService } from '../finance/finance.service';
import { NotificationsService } from '../notifications/notifications.service';
import { BookingMailerService } from './booking-mailer.service';
import { BookingSlotsService } from './booking-slots.service';
import { BookingSettingsService } from './booking-settings.service';
import { verifyBookingManageToken } from '../common/booking-manage-token.util';
import { randomBytes } from 'crypto';
import { BookingWaitlistService } from './booking-waitlist.service';
import { BookingClientsService } from './booking-clients.service';
import { answersFor, pickAddons, feeAfterMiss } from './utils/service-extras.util';
import { priceLinesFor, type BookingPriceLine } from './utils/price-options.util';
import { applyPriceRules, type PriceQuote } from './utils/pricing.util';
import { personDetailsFor } from './utils/person-details.util';
import { checkInStatusAllowed, generateCheckInCode, normalizeCheckInCode, type CheckInOutcome } from './utils/check-in-code.util';
import { BookingDeparturesService } from './booking-departures.service';
import { SellerCreateBookingDto } from './dto/seller-create-booking.dto';
import { zonedLocalToUtc, reminderDueAt } from './utils/zoned-time.util';
import { cancellationOutcome } from './utils/cancellation-tiers.util';
import { signBookingManageToken } from '../common/booking-manage-token.util';
import { advanceAmount, buildPaymentRequest, holdExpiryFrom, usesAdvance, publicPayments, sellerPayments } from './utils/payment-request.util';
import { snapshotPaymentInstructions } from '../common/payment-instructions.util';
import { resolveStoreTimeZone, loadStoreClock, storeStartOfMonth, storeToday } from '../common/store-timezone.util';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { StripeConnectService } from '../stripe-connect/stripe-connect.service';
import { CommissionRulesService } from '../commission-rules/commission-rules.service';
import { BookingAgentsService } from './booking-agents.service';
import { BookingCouponsService } from './booking-coupons.service';
import { hasSensitiveAnswers, maskSensitive } from './utils/sensitive-data.util';
import { roomsFor } from './utils/room-types.util';
import { arrivalWindowEnd, matchServiceArea } from './utils/field-service.util';

/** The date of the i-th repeat: every week, every two weeks, or the same day each month (a short month uses its last day). */
export function repeatDate(base: Date, i: number, every?: string): Date {
  const d = new Date(base);
  if (every === 'month') {
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + i);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
  } else d.setUTCDate(d.getUTCDate() + (every === 'biweek' ? 14 : 7) * i);
  return d;
}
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
/** A placeholder login address (`.invalid`, used for clients who gave only a phone number) is never shown. */
const cleanEmail = (e: any): string => (typeof e === 'string' && e.toLowerCase().endsWith('.invalid') ? '' : (e ?? ''));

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
    @Optional() private readonly waitlist?: BookingWaitlistService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() private readonly bookingSettings?: BookingSettingsService,
    @Optional() private readonly upload?: UploadService,
    @Optional() private readonly departures?: BookingDeparturesService,
    @Optional() private readonly agents?: BookingAgentsService,
    @Optional() private readonly coupons?: BookingCouponsService,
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

  /** A staff login linked to one provider may only act on that provider's own bookings. */
  async assertProviderOwns(storeId: string, bookingId: string, providerId: string): Promise<void> {
    const ok = await this.bookingModel.exists({ _id: bookingId, storeId, $or: [{ providerId }, { providerIds: providerId }] });
    if (!ok) throw new ForbiddenException('This appointment belongs to someone else.');
  }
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
    // Booking dates are stored as UTC midnight of the calendar day, so the day is bounded in UTC (never the server's own zone).
    const dayStart = new Date(date); dayStart.setUTCHours(0, 0, 0, 0);
    const dayEnd = new Date(date); dayEnd.setUTCHours(23, 59, 59, 999);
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
  private async pickSlot(service: any, date: Date, startTime: string, opts: { providerId?: string | null; excludeBookingId?: string; preferProviderId?: string | null; skipNotice?: boolean; partySize?: number } = {}): Promise<any> {
    if (this.slots) return this.slots.findSlot(service, date, startTime, opts);
    const s = await this.findAvailableSlot(String(service._id), service.durationMinutes, service.capacityPerSlot, date, startTime, opts.excludeBookingId);
    return s ? { ...s, providerIds: [], providerId: null } : null;
  }

  /**
   * The real UTC instant of a booking's clock time (`hhmm`): the booking date + that local time in the STORE's time zone. A booking's
   * `date` is UTC midnight of the calendar day and its times are the store's local clock, so the server's own zone must never be used.
   * An unknown store or zone falls back to UTC.
   */
  async instantOf(booking: any, hhmm: string, zones?: Map<string, string>): Promise<Date> {
    let tz = zones?.get(String(booking.storeId));
    if (!tz) {
      tz = 'UTC';
      try {
        const store = await this.storeModel.findById(booking.storeId).select('timezone country').lean();
        tz = resolveStoreTimeZone(store as any);
      } catch { /* no store available (unit tests): UTC */ }
      zones?.set(String(booking.storeId), tz);
    }
    return zonedLocalToUtc(new Date(booking.date).toISOString().slice(0, 10), hhmm, tz);
  }

  /** The subtotal after the service's price rules. `startTime` is the appointment's local "HH:mm" on the store's calendar day `day`. */
  async priceWithRules(service: any, subtotal: number, day: string, startTime: string): Promise<PriceQuote> {
    const rules = (service?.priceRules ?? []) as any[];
    if (!rules.length) { const s = this.round(subtotal); return { subtotal: s, adjustments: [], total: s }; }
    const startsAt = await this.instantOf({ storeId: service.storeId, date: new Date(`${day}T00:00:00.000Z`) }, startTime);
    return applyPriceRules(subtotal, rules, { day, startTime, hoursUntilStart: (startsAt.getTime() - Date.now()) / 3_600_000 });
  }

  private async hoursUntilStart(booking: any): Promise<number> {
    const at = await this.instantOf(booking, String(booking.startTime));
    return (at.getTime() - Date.now()) / 3_600_000;
  }

  private async assertWithinCancellationWindow(booking: any, cancellationWindowHours: number) {
    const hoursUntil = await this.hoursUntilStart(booking);
    if (hoursUntil < cancellationWindowHours) {
      throw new BadRequestException(`This must be done at least ${cancellationWindowHours} hour(s) before the appointment`);
    }
  }

  /**
   * Shopify-style reporting: money a booking brought in appears in the seller's Finance (revenue, tax and sales reports) like any
   * other sale. Informational only for money that never passes through Solvexo (card routed to the seller's own Stripe account,
   * or cash / transfer collected by the seller): nothing is credited and no sale commission is taken. Idempotent per booking and
   * part ("balance" for what is collected later). Never throws: reporting must not break a booking.
   */
  async recordDirectBookingSale(booking: any, amount: number, part: 'paid' | 'balance', viaConnect: boolean, refKey?: string): Promise<void> {
    try {
      if (!(amount > 0)) return;
      const ref = refKey ?? (part === 'balance' ? `${booking._id}:balance` : String(booking._id));
      const svc: any = await this.serviceModel.findById(booking.serviceId).select('name').lean();
      await this.financeService.recordSale(
        String(booking.storeId), String(booking.sellerId), ref, this.round(amount),
        `Booking — "${svc?.name ?? 'Appointment'}"${part === 'balance' ? ' (balance collected)' : ''}`,
        0, null, String(booking.currency || 'USD').toUpperCase(), viaConnect ? 'stripe' : 'manual', viaConnect, 0, true,
      );
    } catch (e: any) {
      this.logger.warn(`Finance record failed for booking ${booking._id}: ${e?.message}`);
    }
  }

  /** The card refund of a cancelled booking also shows in Finance (informational row, capped at what was recorded). */
  private async recordDirectBookingRefund(booking: any, amount: number): Promise<void> {
    try {
      if (!(amount > 0)) return;
      await this.financeService.recordRefund(
        String(booking.storeId), String(booking.sellerId), String(booking._id), this.round(amount), undefined, undefined,
        { description: 'Booking cancelled — refunded to the customer', currency: String(booking.currency || 'USD').toUpperCase() },
      );
    } catch (e: any) {
      this.logger.warn(`Finance refund record failed for booking ${booking._id}: ${e?.message}`);
    }
  }

  /**
   * Returns the card money of a cancelled booking. Only when the charge went straight to the seller's own Stripe account (the
   * platform never held it): the refund reverses that transfer. Anything else, or a Stripe refusal, is flagged for the seller to
   * return by hand. `keepAmount` is a late-cancel fee the seller keeps. Never throws: the cancellation itself must still go through.
   */
  private async refundCardPayment(booking: any, keepAmount: number): Promise<void> {
    const paid = Number(booking.amountPaid ?? 0);
    const owed = this.round(paid - Number(booking.refundedAmount ?? 0) - Math.max(0, keepAmount));
    if (!booking.providerChargeId || paid <= 0 || owed <= 0 || booking.paymentProvider === 'pay_later') return;
    try {
      let routed = booking.connectRouted;
      if (routed === null || routed === undefined) routed = !!(await this.stripeConnectService.getEligibleConnectAccountForStore(String(booking.storeId)).catch(() => null));
      if (!routed) { booking.refundStatus = 'manual'; return; }
      const r = await this.gateway.refund(booking.providerChargeId, owed, 'requested_by_customer', { reverseTransfer: true });
      if (r.success) { booking.refundedAmount = this.round(Number(booking.refundedAmount ?? 0) + owed); booking.refundStatus = 'refunded'; }
      else { booking.refundStatus = 'failed'; this.logger.warn(`Booking ${booking._id} refund failed: ${r.failureReason}`); }
    } catch (e: any) {
      booking.refundStatus = 'failed';
      this.logger.warn(`Booking ${booking._id} refund error: ${e?.message}`);
    }
  }

  /** Shared cancel-state transition — releases a redeemed package session back to the purchase, if any. No real-money refund is issued (matches this codebase's existing "no live Stripe charge-refund flow in the app path" limitation — see CLAUDE.md). */
  async releaseBookingSlot(booking: any, status: string, reason?: string, keepAmount = 0) {
    booking.status = status;
    booking.cancellationReason = reason ?? null;
    // Payments that were never made are closed with the booking (a receipt that is still waiting for the seller is kept as it is).
    for (const p of booking.payments ?? []) if (p.status === 'awaiting' || p.status === 'rejected') p.status = 'void';
    booking.holdExpiresAt = null;
    // A discount code or gift certificate used by this booking goes back to where it came from.
    if (booking.couponId) { await this.coupons?.release(booking).catch(() => undefined); booking.couponId = null; }
    const refundedBefore = Number(booking.refundedAmount ?? 0);
    await this.refundCardPayment(booking, keepAmount);
    await booking.save();
    await this.recordDirectBookingRefund(booking, Number(booking.refundedAmount ?? 0) - refundedBefore);
    void this.waitlist?.onSlotFreed(booking.serviceId, booking.date);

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
    const res: any = await this.bookCore(buyerId, dto, idempotencyKey, storeId);
    const booking = res?.data?.booking;
    if (booking) {
      void this.notifySeller(booking, 'new');
      // Weekly repeats are only for services paid at the appointment (a card would be charged several times otherwise).
      if (dto.repeatWeeks && dto.repeatWeeks > 1 && booking.paymentProvider === 'pay_later' && booking.status === 'confirmed') {
        const service = await this.serviceModel.findById(booking.serviceId).lean();
        if (service) res.data.repeats = await this.createRepeats(booking, service, dto.repeatWeeks, dto.repeatEvery);
      }
      // More services right after this one (a haircut and then a facial): same day, same person when possible, one after the other.
      if (dto.extraServiceIds?.length && booking.paymentProvider === 'pay_later' && booking.status === 'confirmed' && !dto.packagePurchaseId && (booking.partySize || 1) === 1) {
        res.data.extras = await this.createCompanions(booking, dto.extraServiceIds);
      }
    }
    return res;
  }

  /**
   * What this booking would cost, before booking: the same numbers bookCore will charge (price options / people / add-ons / the date's own
   * price / the service's price rules), plus the advance when the service asks for one. Public: it reveals nothing the service page does not.
   */
  async quote(storeId: string, serviceId: string, dto: { date?: string; startTime?: string; options?: any; partySize?: number; addonIds?: string[]; departureId?: string; rooms?: any; couponCode?: string; locationType?: string; serviceAddress?: { addressLine1?: string; city?: string } }) {
    const service: any = await this.serviceModel.findOne({ _id: serviceId, storeId, status: 'active', isDelete: false }).lean();
    if (!service) throw new NotFoundException('Service not found or inactive');
    let day = String(dto.date ?? '').slice(0, 10);
    let startTime = String(dto.startTime ?? '');
    let departure: any = null;
    if (service.bookingMode === 'departures') {
      if (!this.departures) throw new BadRequestException('Dated bookings are not available right now.');
      departure = await this.departures.assertBookable(service, dto.departureId, 1);
      day = new Date(departure.date).toISOString().slice(0, 10);
      startTime = departure.startTime;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)) throw new BadRequestException('Pick a date and a time first.');
    const options: any[] = service.priceOptions ?? [];
    const pick = options.length ? priceLinesFor(options, dto.options) : null;
    const party = pick ? pick.people : Math.max(1, Math.floor(Number(dto.partySize) || 1));
    const addons = pickAddons(service.addons, dto.addonIds);
    const addonsTotal = addons.reduce((n, a) => n + a.price, 0);
    const unit = departure && typeof departure.price === 'number' ? departure.price : service.price;
    const roomExtra = roomsFor(service.roomTypes, dto.rooms, party).extra;
    // The travel fee of the area the address falls in (no address yet = no fee shown yet; booking refuses an address we do not serve).
    const quoteArea = dto.locationType === 'customer_address' && service.serviceAreas?.length ? matchServiceArea(service.serviceAreas, dto.serviceAddress) : null;
    const travelFee = quoteArea?.travelFee ?? 0;
    const subtotal = this.round((pick ? pick.base + addonsTotal * party : (unit + addonsTotal) * party) + roomExtra + travelFee);
    const q = await this.priceWithRules(service, subtotal, day, startTime);
    // A discount code: a wrong one is an answer for the page to show, not an error.
    let couponDiscount = 0; let couponError: string | null = null;
    if (dto.couponCode && this.coupons) {
      const pv = await this.coupons.preview(storeId, dto.couponCode, serviceId, q.total);
      if (pv && 'error' in pv) couponError = pv.error; else if (pv) couponDiscount = pv.discount;
    }
    const total = this.round(q.total - couponDiscount);
    const advance = usesAdvance(service, total) ? advanceAmount(total, service.depositPercent) : 0;
    return { success: true, data: { currency: service.currency, party, roomExtra, travelFee, areaName: quoteArea?.name ?? null, subtotal: q.subtotal, adjustments: q.adjustments, couponDiscount, couponError, total, advance, balance: advance ? this.round(total - advance) : 0 } };
  }

  private async bookCore(buyerId: string, dto: BookAppointmentDto, idempotencyKey?: string, storeId?: string) {
    const service = await this.serviceModel.findOne({ _id: dto.serviceId, status: 'active', isDelete: false });
    if (!service) throw new NotFoundException('Service not found or inactive');
    if (storeId && String(service.storeId) !== storeId) {
      throw new ForbiddenException("This service does not belong to this app's store");
    }

    const store = await this.storeModel.findById(service.storeId);
    if (!store || store.isDelete || store.status !== 'active') {
      throw new BadRequestException('This store is not currently accepting bookings');
    }

    // A service that sells seats on fixed dates: the day and time come from the date the customer picked, not from the request.
    const isDeparture = (service as any).bookingMode === 'departures';
    if (isDeparture) {
      if (!this.departures) throw new BadRequestException('Dated bookings are not available right now.');
      if (dto.packagePurchaseId) throw new BadRequestException('A package session cannot be used for a dated booking.');
      const picked = await this.departures.assertBookable(service, dto.departureId, 1);
      dto.date = new Date(picked.date).toISOString().slice(0, 10);
      dto.startTime = picked.startTime;
    }
    const date = new Date(dto.date);
    if (isNaN(date.getTime())) throw new BadRequestException('Invalid date');

    // A service with price options: the customer picks a quantity of each, and the people are their sum.
    const priceOptions: any[] = (service as any).priceOptions ?? [];
    const optionPick = priceOptions.length && !dto.packagePurchaseId ? priceLinesFor(priceOptions, dto.options) : null;
    const party = optionPick ? optionPick.people : Math.max(1, Math.floor(Number(dto.partySize) || 1));
    const priceLines: BookingPriceLine[] = optionPick?.lines ?? [];
    const departure: any = isDeparture ? await this.departures!.assertBookable(service, dto.departureId, party) : null;
    if (party > Math.max(1, Number((service as any).maxPartySize) || 1)) throw new BadRequestException('This booking cannot cover that many people.');
    if (party > 1 && dto.packagePurchaseId) throw new BadRequestException('A package session covers one person.');
    const answers = answersFor((service as any).questions, dto.answers, { storeId: String((service as any).storeId) });
    const people = personDetailsFor((service as any).personQuestions, dto.people, party);
    const policy = String((service as any).cancellationPolicy || '').trim();
    if (policy && !dto.acceptPolicy) throw new BadRequestException('Please accept the cancellation policy to book.');
    const addons = pickAddons((service as any).addons, dto.addonIds);

    const locationType = dto.locationType ?? service.locationTypes[0];
    if (!locationType || !service.locationTypes.includes(locationType)) {
      throw new BadRequestException(`This service does not support location type "${locationType}"`);
    }
    if (locationType === 'customer_address' && !dto.serviceAddress) {
      throw new BadRequestException('serviceAddress is required when booking a "customer_address" appointment');
    }

    const slot = departure
      ? { endTime: departure.startTime, providerId: null, providerIds: [], resourceId: null }
      : await this.pickSlot(service, date, dto.startTime, { providerId: dto.providerId || null, partySize: party });
    if (!slot) throw new BadRequestException('This time slot is not available');

    // ── Redeem against a purchased package instead of charging ──────────────
    let packagePurchase: any = null;
    const addonsTotal = addons.reduce((sum, a) => sum + a.price, 0);
    // A dated trip can have its own price for that date (high season, a cheaper departure).
    const unitPrice = departure && typeof departure.price === 'number' ? departure.price : service.price;
    const roomPick = dto.packagePurchaseId ? { lines: [], extra: 0 } : roomsFor((service as any).roomTypes, dto.rooms, party);
    // A visit to the customer's address: only inside the areas the team serves, and each area can add a travel fee.
    const visitArea = locationType === 'customer_address' && (service as any).serviceAreas?.length ? matchServiceArea((service as any).serviceAreas, dto.serviceAddress) : null;
    if (locationType === 'customer_address' && (service as any).serviceAreas?.length && !visitArea) throw new BadRequestException('Sorry, we do not visit that address yet. Please contact the store.');
    const visitFee = dto.packagePurchaseId ? 0 : visitArea?.travelFee ?? 0;
    const subtotal = this.round((optionPick ? optionPick.base + addonsTotal * party : (unitPrice + addonsTotal) * party) + roomPick.extra + visitFee);
    let quote: PriceQuote = { subtotal, adjustments: [], total: subtotal };
    let price = subtotal;
    let priceBeforeCoupon = 0; let previewDiscount = 0;
    if (dto.packagePurchaseId) {
      packagePurchase = await this.purchaseModel.findOne({ _id: dto.packagePurchaseId, buyerId, serviceId: dto.serviceId });
      if (!packagePurchase) throw new NotFoundException('Package purchase not found for this service');
      if (packagePurchase.status !== 'active') throw new BadRequestException(`This package is "${packagePurchase.status}" and cannot be redeemed`);
      if (packagePurchase.expiresAt.getTime() < Date.now()) throw new BadRequestException('This package has expired');
      if (packagePurchase.sessionsRemaining <= 0) throw new BadRequestException('No sessions remaining on this package');
      price = 0;
    } else {
      // Weekend / season / evening / last-minute rules of the service, applied by the ONE pricing function.
      quote = await this.priceWithRules(service, subtotal, date.toISOString().slice(0, 10), String(dto.startTime));
      price = quote.total;
      // A discount code or gift certificate: checked now so the advance and the charge use the real price; used up just before saving.
      if (dto.couponCode && this.coupons) {
        const pv = await this.coupons.preview(String(service.storeId), dto.couponCode, String(service._id), price);
        if (pv && 'error' in pv) throw new BadRequestException(pv.error);
        if (pv) { priceBeforeCoupon = price; previewDiscount = pv.discount; price = this.round(price - pv.discount); }
      }
    }

    // "Pay at the appointment": no card, no Connect account needed. The seller collects the price themselves.
    // A free booking (price 0) has nothing to charge: confirm it at once, no card and no Stripe account needed.
    const payLater = !dto.packagePurchaseId && ((service as any).paymentMode === 'pay_later' || price <= 0);
    if (!payLater && !dto.packagePurchaseId) await this.assertNotGuestForCard(buyerId);
    await this.assertGuestRules(buyerId, String(service.storeId), dto);
    // A deposit: only part of the price is charged now by card, the rest is collected at the appointment.
    const depositPct = !dto.packagePurchaseId && !payLater ? Math.min(90, Math.max(0, Number((service as any).depositPercent) || 0)) : 0;
    const chargeNow = depositPct > 0 ? this.round(price * depositPct / 100) : price;
    const connectRoute = dto.packagePurchaseId || payLater ? null : await this.resolveConnectForCharge(String(service.storeId), chargeNow);

    // An ADVANCE by transfer (paid at the appointment + a deposit): the seats are held, the customer sends the advance to the seller and
    // uploads a receipt, and the booking is confirmed once the seller approves it. Refused before anything is saved when the store
    // has no payment details to show.
    const advanceAmt = usesAdvance(service as any, price, !!dto.packagePurchaseId) ? advanceAmount(price, (service as any).depositPercent) : 0;
    const advance = advanceAmt > 0;
    const advanceInstructions = advance ? await snapshotPaymentInstructions(this.db, String(service.storeId)) : [];
    if (advance && !advanceInstructions.length) {
      throw new BadRequestException('This store has not set up payment details yet, so it cannot take an advance right now. Please contact the store.');
    }
    const holdUntil = advance ? holdExpiryFrom(new Date(), (service as any).advanceHoldHours) : null;

    // An agent code typed by the customer: a wrong code stops the booking before anything is saved.
    const agent = await this.agents?.resolveCode(String(service.storeId), dto.agentCode);
    let applied: any = null;
    if (previewDiscount > 0) {
      applied = await this.coupons!.redeem(String(service.storeId), dto.couponCode, String(service._id), priceBeforeCoupon);
      if (!applied || applied.couponDiscount !== previewDiscount) {
        if (applied) await this.coupons!.release(applied).catch(() => undefined);
        throw new ConflictException('The price of that code just changed. Please check the total and book again.');
      }
    }
    let booking: any;
    try {
      booking = await this.bookingModel.create({
        ...(agent ?? {}),
        ...(applied ?? {}),
        serviceId: dto.serviceId,
        packagePurchaseId: dto.packagePurchaseId ?? null,
        sellerId: service.sellerId,
        storeId: service.storeId,
        buyerId,
        date,
        startTime: dto.startTime,
        endTime: slot.endTime,
        departureId: departure ? String(departure._id) : null,
        endDate: departure?.endDate ?? null,
        locationType,
        serviceAddress: dto.serviceAddress ?? null,
        meetingLink: locationType === 'virtual' ? (service as any).meetingUrl ?? null : null,
        price,
        currency: service.currency,
        paymentProvider: dto.packagePurchaseId ? null : payLater ? 'pay_later' : this.gateway.providerName,
        status: payLater && !advance ? 'confirmed' : 'pending_payment',
        holdExpiresAt: holdUntil,
        payments: advance ? [buildPaymentRequest({ kind: 'advance', amount: advanceAmt, dueAt: holdUntil, instructions: advanceInstructions, by: buyerId })] : [],
        buyerNote: dto.buyerNote ?? null,
        partySize: party,
        addons,
        priceLines,
        priceAdjustments: quote.adjustments,
        rooms: roomPick.lines,
        areaName: visitArea?.name ?? null, travelFee: visitFee, arrivalWindowEnd: arrivalWindowEnd(dto.startTime, Number((service as any).arrivalWindowMinutes) || 0),
        people,
        answers,
        hasSensitive: hasSensitiveAnswers(answers as any, people as any),
        policyAcceptedAt: policy ? new Date() : null,
        customerPhone: dto.phone ? String(dto.phone).trim().slice(0, 30) : null,
        clientKey: buyerId,
        createdBy: 'customer',
        providerId: slot.providerId ?? null, providerIds: (slot as any).providerIdsChosen ?? [], resourceId: (slot as any).resourceId ?? null,
        amountPaid: 0,
        balanceDue: payLater ? price : this.round(price - chargeNow),
      });
    } catch (err: any) {
      if (applied) await this.coupons!.release(applied).catch(() => undefined);
      if (err?.code === 11000) throw new ConflictException('You already have a booking for this time slot');
      throw err;
    }
    // Two customers can race for the last seats: the booking that went over the limit gives way.
    if (departure && (await this.departures!.isOverbooked(String(departure._id), String(booking._id)))) {
      // Nothing was charged yet, so the losing attempt is simply removed (it must not show up as "cancelled by seller").
      await this.bookingModel.deleteOne({ _id: booking._id });
      if (applied) await this.coupons!.release(applied).catch(() => undefined);
      throw new ConflictException('Someone just booked the last seats on this date. Please choose another date.');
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

    // ── Advance by transfer — seats are held, nothing is confirmed until the seller approves the receipt ──
    if (advance) {
      void this.mailer?.send('booking_advance_requested', booking, service as any, undefined, { amount: advanceAmt, dueAt: holdUntil, instructions: advanceInstructions });
      return { success: true, data: { booking, awaitingAdvance: true, payments: publicPayments((booking as any).payments), manageToken: signBookingManageToken(String(booking._id)) } };
    }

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
    booking.connectRouted = !!connectRoute;
    booking.amountPaid = chargeNow;
    await booking.save();

    // Connect-settled: the money is already in the seller's own account — a ledger credit would let them withdraw it twice.
    // It is still recorded as an informational sale so Finance reports are complete.
    if (connectRoute) await this.recordDirectBookingSale(booking, chargeNow, 'paid', true);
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
    const pkg = await this.packageModel.findOne({ _id: packageId, status: 'active' });
    if (!pkg) throw new NotFoundException('Package not found or inactive');
    if (storeId && String(pkg.storeId) !== storeId) {
      throw new ForbiddenException("This package does not belong to this app's store");
    }

    const service = await this.serviceModel.findById(pkg.serviceId);
    if (!service || service.isDelete) throw new NotFoundException('Service not found');

    // The seller chose to collect this package themselves (cash / transfer): nothing is charged, it waits for "Mark as paid".
    const mode = (pkg as any).paymentMode ?? ((service as any).paymentMode === 'pay_later' ? 'pay_later' : 'online');
    if (mode === 'pay_later') return this.purchasePackagePayLater(buyerId, pkg);
    await this.assertNotGuestForCard(buyerId);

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

  /** A package the customer will pay for at the store: no card, no ledger entry. Sessions stay locked until the seller marks it paid. */
  private async purchasePackagePayLater(buyerId: string, pkg: any) {
    const users: any = (this.db.repositories as any).userModel;
    const u = users?.findById ? await users.findById(buyerId).select('isGuest').lean() : null;
    if (u?.isGuest) throw new BadRequestException('Please sign in to buy a package.');
    const open = await this.purchaseModel.countDocuments({ buyerId, packageId: String(pkg._id), status: 'awaiting_payment' });
    if (open >= 2) throw new BadRequestException('You already have this package waiting for payment. Pay the store and ask them to confirm it.');
    const now = new Date();
    const purchase = await this.purchaseModel.create({
      packageId: String(pkg._id), serviceId: pkg.serviceId, sellerId: pkg.sellerId, storeId: pkg.storeId, buyerId,
      sessionsTotal: pkg.sessionsCount, sessionsRemaining: pkg.sessionsCount,
      purchasedAt: now, expiresAt: new Date(now.getTime() + pkg.validityDays * 86_400_000),
      amountPaid: 0, amountDue: pkg.price, currency: pkg.currency, paymentProvider: 'pay_later', providerChargeId: null,
      status: 'awaiting_payment',
    });
    this.notificationsService.notify({
      recipientId: pkg.sellerId, recipientRole: 'seller', type: NOTIFICATION_TYPES.PACKAGE_PURCHASED,
      title: 'Package waiting for payment',
      body: `A client asked for "${pkg.name}" (${pkg.sessionsCount} sessions). Mark it paid in Appointments once you have been paid.`,
      data: { packagePurchaseId: String(purchase._id), storeId: String(pkg.storeId) },
    }).catch(() => {});
    return { success: true, message: 'Package reserved. Pay the store, then it is unlocked.', data: { purchase } };
  }

  /** The seller's list of package purchases (default: the ones still waiting for payment). */
  async listStorePackagePurchases(sellerId: string, storeId: string, status?: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const q: any = { storeId };
    if (status && ['awaiting_payment', 'active', 'expired', 'fully_used', 'cancelled'].includes(status)) q.status = status;
    const rows: any[] = await this.purchaseModel.find(q).sort({ createdAt: -1 }).limit(200).lean();
    const pkgs: any[] = await this.packageModel.find({ _id: { $in: [...new Set(rows.map((r) => r.packageId))].filter((x) => /^[a-f0-9]{24}$/i.test(String(x))) } }).select('name').lean();
    const svcs: any[] = await this.serviceModel.find({ _id: { $in: [...new Set(rows.map((r) => r.serviceId))] } }).select('name').lean();
    const buyerIds = [...new Set(rows.map((r) => String(r.buyerId)))].filter((x) => /^[a-f0-9]{24}$/i.test(x));
    const users: any[] = buyerIds.length ? await (this.db.repositories as any).userModel.find({ _id: { $in: buyerIds } }).select('name email contactEmail').lean() : [];
    const pn = Object.fromEntries(pkgs.map((p) => [String(p._id), p.name])); const sn = Object.fromEntries(svcs.map((s) => [String(s._id), s.name]));
    const un = Object.fromEntries(users.map((u) => [String(u._id), u]));
    return { success: true, data: rows.map((r) => ({ ...r, packageName: pn[r.packageId] ?? 'Package', serviceName: sn[r.serviceId] ?? 'Service', buyerName: un[String(r.buyerId)]?.name ?? '', buyerEmail: un[String(r.buyerId)]?.contactEmail || un[String(r.buyerId)]?.email || '' })) };
  }

  /** The seller was paid: unlock the sessions. The validity period starts now, not when the client asked. */
  async markPackagePaid(sellerId: string, storeId: string, purchaseId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const purchase: any = await this.purchaseModel.findOne({ _id: purchaseId, storeId });
    if (!purchase) throw new NotFoundException('Package purchase not found');
    if (purchase.status !== 'awaiting_payment') throw new BadRequestException(`This package is "${purchase.status}", there is nothing to confirm.`);
    const pkg: any = await this.packageModel.findById(purchase.packageId).select('validityDays name').lean();
    const now = new Date();
    // Atomic claim, so a double click or two staff members cannot activate it twice.
    const claimed = await this.purchaseModel.findOneAndUpdate(
      { _id: purchaseId, storeId, status: 'awaiting_payment' },
      { $set: { status: 'active', amountPaid: purchase.amountDue, amountDue: 0, purchasedAt: now, expiresAt: new Date(now.getTime() + (pkg?.validityDays ?? 90) * 86_400_000) } },
      { new: true },
    );
    if (!claimed) throw new BadRequestException('This package was already confirmed.');
    this.notificationsService.notify({
      recipientId: String(purchase.buyerId), recipientRole: 'user', type: NOTIFICATION_TYPES.PACKAGE_PURCHASED,
      title: 'Package unlocked', body: `Your package "${pkg?.name ?? ''}" is paid. You can book your ${purchase.sessionsTotal} session(s) now.`,
      data: { packagePurchaseId: String(purchase._id) },
    }).catch(() => {});
    return { success: true, message: 'Package marked as paid', data: claimed };
  }

  /** The client never paid: drop the reservation. Only a package that is still waiting for payment can be cancelled this way. */
  async cancelPendingPackage(sellerId: string, storeId: string, purchaseId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const done = await this.purchaseModel.findOneAndUpdate({ _id: purchaseId, storeId, status: 'awaiting_payment' }, { $set: { status: 'cancelled', amountDue: 0 } }, { new: true });
    if (!done) throw new BadRequestException('Only a package that is waiting for payment can be cancelled here.');
    return { success: true, message: 'Package cancelled', data: done };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // BUYER — MY BOOKINGS / MY PACKAGES
  // ═══════════════════════════════════════════════════════════════════════════

  /** A guest session may only book when the seller allows it, and must give the contact details the seller asked for. */
  private async assertGuestRules(buyerId: string, storeId: string, dto: BookAppointmentDto) {
    const users: any = (this.db.repositories as any).userModel;
    const u = users?.findById ? await users.findById(buyerId).select('isGuest name contactEmail').lean() : null;
    if (!u?.isGuest) return;
    if (!this.bookingSettings) throw new ForbiddenException('Please sign in to book.');
    if (dto.packagePurchaseId) throw new BadRequestException('Please sign in to use a package.');
    await this.bookingSettings.assertGuestMayBook(storeId, { name: u.name, phone: dto.phone, email: u.contactEmail, note: dto.buyerNote });
  }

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

    const rows = bookings.map((b: any) => ({ ...b, payments: publicPayments(b.payments), service: serviceMap[b.serviceId] ?? null }));
    return { success: true, data: { pagination: { page, limit, total, pages: Math.ceil(total / limit) }, bookings: rows } };
  }

  async getMyBookingById(buyerId: string, id: string, storeId?: string) {
    const booking = await this.verifyMyBooking(buyerId, id, storeId);
    const service = await this.serviceModel.findById(booking.serviceId).lean();
    if (['confirmed', 'completed'].includes(booking.status)) await this.ensureCheckInCode(booking);
    return { success: true, data: { ...booking.toObject(), payments: publicPayments((booking as any).payments), service: service ?? null } };
  }

  async cancelMyBooking(buyerId: string, id: string, reason?: string, storeId?: string) {
    const booking = await this.verifyMyBooking(buyerId, id, storeId);
    if (!['pending_payment', 'confirmed'].includes(booking.status)) {
      throw new BadRequestException(`Cannot cancel a booking with status "${booking.status}"`);
    }

    // A receipt for an advance is waiting for the seller: cancelling here could lose track of money that may already have arrived.
    if ((booking as any).payments?.some((p: any) => p.status === 'submitted')) {
      throw new BadRequestException('Your payment receipt is waiting for the store to check. Please contact the store to cancel.');
    }

    const service: any = await this.serviceModel.findById(booking.serviceId).lean();
    booking.balanceDue = 0; // a cancelled booking owes nothing, unless it is cancelled late under an "allow, with a fee" policy
    booking.feeDue = false;
    let keep = 0;
    const tiers = service?.cancellationTiers ?? [];
    if (service && tiers.length) {
      // Cancellation tiers: always allowed, the price of cancelling depends on how close the start is. A booking still waiting for its
      // advance was never confirmed, so dropping it costs nothing.
      if (booking.status !== 'pending_payment') {
        const o = cancellationOutcome({ tiers, hoursUntil: await this.hoursUntilStart(booking), price: booking.price, amountPaid: booking.amountPaid ?? 0 });
        booking.balanceDue = o.feeDue;
        booking.feeDue = o.feeDue > 0;
        keep = Math.min(Number(booking.amountPaid ?? 0), o.keep);
        // Money sent by transfer goes back by transfer: the seller sees how much and marks it returned.
        if (booking.paymentProvider === 'pay_later' && o.refundDue > 0) { (booking as any).refundDue = o.refundDue; booking.refundStatus = 'manual'; }
      }
    } else {
      if (service) {
        const window = service.cancellationWindowHours ?? 24;
        if (service.lateCancelPolicy === 'allow') {
          if ((await this.hoursUntilStart(booking)) < window) {
            const due = feeAfterMiss(booking.price, service.noShowFeePercent ?? 0, booking.amountPaid ?? 0);
            booking.balanceDue = due;
            booking.feeDue = due > 0;
          }
        } else {
          await this.assertWithinCancellationWindow(booking, window);
        }
      }
      keep = booking.feeDue || (service?.lateCancelPolicy === 'allow' && (await this.hoursUntilStart(booking)) < (service?.cancellationWindowHours ?? 24))
        ? Math.min(Number(booking.amountPaid ?? 0), this.round((booking.price * (service?.noShowFeePercent ?? 0)) / 100)) : 0;
    }
    await this.releaseBookingSlot(booking, 'cancelled_by_buyer', reason, keep);
    void this.notifySeller(booking, 'cancelled');
    void this.mailer?.send('booking_cancelled', booking, service, reason);
    return { success: true, message: 'Booking cancelled', data: booking };
  }

  async rescheduleMyBooking(buyerId: string, id: string, dto: RescheduleBookingDto, storeId?: string) {
    const booking = await this.verifyMyBooking(buyerId, id, storeId);
    if (booking.status !== 'confirmed') {
      throw new BadRequestException(`Cannot reschedule a booking with status "${booking.status}"`);
    }

    const service = await this.serviceModel.findById(booking.serviceId);
    if (!service) throw new NotFoundException('Service not found');
    await this.assertWithinCancellationWindow(booking, service.cancellationWindowHours ?? 24);
    if ((booking as any).departureId) return this.moveToDeparture(booking, service, dto.departureId, false);
    if (dto.departureId) throw new BadRequestException('This booking is not for a fixed date.');

    const date = new Date(dto.date);
    if (isNaN(date.getTime())) throw new BadRequestException('Invalid date');

    const slot = await this.pickSlot(service, date, dto.startTime, { excludeBookingId: String(booking._id), preferProviderId: booking.providerId, partySize: booking.partySize || 1 });
    if (slot) { booking.providerId = slot.providerId ?? null; booking.providerIds = (slot as any).providerIdsChosen ?? []; booking.resourceId = (slot as any).resourceId ?? null; }
    if (!slot) throw new BadRequestException('This time slot is not available');

    const oldDate = booking.date;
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

    void this.waitlist?.onSlotFreed(booking.serviceId, oldDate);
    void this.notifySeller(booking, 'moved');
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

  async listSellerBookings(sellerId: string, storeId: string, query: any, canSeePrivate = false) {
    await this.verifyStoreOwnership(sellerId, storeId);

    const page  = Math.max(1, parseInt(query.page) || 1);
    // The calendar asks for a whole week or month at once (from/to), so it may read more rows per call.
    const limit = Math.min(query.from && query.to ? 500 : 100, parseInt(query.limit) || 20);
    const skip  = (page - 1) * limit;

    const filter: any = { storeId };
    if (query.status) filter.status = query.status;
    // "Needs me" lists: receipts to review, holds waiting for an advance, balances past their due date.
    if (query.needs === 'review') filter.payments = { $elemMatch: { status: 'submitted' } };
    else if (query.needs === 'advance_waiting') { filter.status = 'pending_payment'; filter['payments.kind'] = 'advance'; }
    else if (query.needs === 'balance_overdue') filter.payments = { $elemMatch: { kind: 'balance', status: { $in: ['awaiting', 'rejected', 'submitted'] }, dueAt: { $lt: new Date() } } };
    if (query.serviceId) filter.serviceId = query.serviceId;
    if (query.providerId) filter.$or = [{ providerId: String(query.providerId) }, { providerIds: String(query.providerId) }];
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

    const buyerIds = [...new Set(bookings.map((b: any) => String(b.buyerId)))].filter((x) => /^[a-f0-9]{24}$/i.test(x));
    const buyers = await this.db.repositories.userModel.find({ _id: { $in: buyerIds } }).select('name email phone profileImage').lean();
    const buyerMap = Object.fromEntries(buyers.map((u: any) => [u._id.toString(), u]));

    const serviceIds = [...new Set(bookings.map((b: any) => b.serviceId))];
    const services = await this.serviceModel.find({ _id: { $in: serviceIds } }).select('name').lean();
    const serviceNames = Object.fromEntries(services.map((sv: any) => [sv._id.toString(), sv.name]));

    const providerNames = this.slots ? await this.slots.providerNames(bookings.map((b: any) => b.providerId)) : {};
    const rows = bookings.map((raw: any) => { const b: any = canSeePrivate ? raw : maskSensitive(raw); return ({ ...b, payments: sellerPayments(b.payments), providerName: b.providerId ? providerNames[b.providerId] ?? null : null, serviceName: serviceNames[b.serviceId] ?? 'Deleted service', buyer: buyerMap[b.buyerId] ? { ...buyerMap[b.buyerId], email: cleanEmail((buyerMap[b.buyerId] as any).email), phone: b.customerPhone ?? (buyerMap[b.buyerId] as any).phone ?? null } : { name: b.customerName ?? 'Unknown', email: b.customerEmail ?? 'N/A', phone: b.customerPhone ?? null } }); });
    return { success: true, data: { pagination: { page, limit, total, pages: Math.ceil(total / limit) }, bookings: rows } };
  }

  async getSellerBookingById(sellerId: string, storeId: string, id: string, canSeePrivate = false) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    const [service, buyer] = await Promise.all([
      this.serviceModel.findById(booking.serviceId).lean(),
      /^[a-f0-9]{24}$/i.test(String(booking.buyerId)) ? this.db.repositories.userModel.findById(booking.buyerId).select('name email phone profileImage').lean() : Promise.resolve(null),
    ]);
    const plain: any = canSeePrivate ? booking.toObject() : maskSensitive(booking.toObject() as any);
    return { success: true, data: { ...plain, service: service ?? null, buyer: buyer ? { ...buyer, email: cleanEmail((buyer as any).email) } : null } };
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

  /** A tip is a plain amount the seller records; it never moves money through the platform. */
  private cleanTip(tip: unknown): number | null {
    if (tip === undefined || tip === null || tip === '') return null;
    const n = Number(tip);
    if (!Number.isFinite(n) || n < 0 || n > 1_000_000) throw new BadRequestException('The tip must be a positive amount.');
    return Math.round(n * 100) / 100;
  }

  async setTip(sellerId: string, storeId: string, id: string, tip: unknown) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    if (booking.status !== 'completed') throw new BadRequestException('A tip can be recorded once the appointment is completed.');
    booking.tipAmount = this.cleanTip(tip) ?? 0;
    await booking.save();
    return { success: true, data: booking };
  }

  async completeBooking(sellerId: string, storeId: string, id: string, tip?: unknown) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    if (booking.status !== 'confirmed') {
      throw new BadRequestException(`Cannot complete a booking with status "${booking.status}"`);
    }
    const tipAmount = this.cleanTip(tip);
    booking.status = 'completed';
    if (tipAmount !== null) booking.tipAmount = tipAmount;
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
    // A guest or a walk-in has no app account: the e-mail is how they hear about it.
    void this.mailer?.send('booking_cancelled', booking, await this.serviceModel.findById(booking.serviceId).select('name').lean() as any, reason);

    return { success: true, message: 'Booking cancelled', data: booking };
  }

  async sellerRescheduleBooking(sellerId: string, storeId: string, id: string, dto: RescheduleBookingDto) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    if (!['pending_payment', 'confirmed'].includes(booking.status)) {
      throw new BadRequestException(`Cannot reschedule a booking with status "${booking.status}"`);
    }

    const service = await this.serviceModel.findById(booking.serviceId);
    if (!service) throw new NotFoundException('Service not found');
    if ((booking as any).departureId) return this.moveToDeparture(booking, service, dto.departureId, true);

    const date = new Date(dto.date);
    if (isNaN(date.getTime())) throw new BadRequestException('Invalid date');

    const slot = await this.pickSlot(service, date, dto.startTime, { excludeBookingId: String(booking._id), preferProviderId: booking.providerId, skipNotice: true, partySize: booking.partySize || 1 });
    if (slot) { booking.providerId = slot.providerId ?? null; booking.providerIds = (slot as any).providerIdsChosen ?? []; booking.resourceId = (slot as any).resourceId ?? null; }
    if (!slot) throw new BadRequestException('This time slot is not available');

    const oldDate = booking.date;
    booking.date = date;
    booking.startTime = dto.startTime;
    booking.endTime = slot.endTime;
    booking.reminderSentAt = null;
    await booking.save();

    void this.waitlist?.onSlotFreed(booking.serviceId, oldDate);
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

  /** Tells the owner about a booking a customer made, cancelled or moved. Never throws into the customer's action. */
  private async notifySeller(booking: any, kind: 'new' | 'cancelled' | 'moved'): Promise<void> {
    try {
      if (booking.createdBy === 'seller') return;
      const svc: any = await this.serviceModel.findById?.(booking.serviceId)?.select?.('name')?.lean?.();
      const when = `${new Date(booking.date).toDateString()} at ${booking.startTime}`;
      const word = kind === 'new' ? 'New appointment' : kind === 'cancelled' ? 'Appointment cancelled' : 'Appointment moved';
      await this.notificationsService.notify({
        recipientId: booking.sellerId,
        recipientRole: 'seller',
        storeId: String(booking.storeId),
        type: kind === 'new' ? NOTIFICATION_TYPES.NEW_BOOKING : NOTIFICATION_TYPES.BOOKING_CHANGED,
        title: word,
        body: `${svc?.name ?? 'An appointment'} on ${when}.`,
        data: { bookingId: String(booking._id), storeId: String(booking.storeId) },
      });
    } catch (e: any) {
      this.logger.warn(`seller notification failed: ${e?.message}`);
    }
  }

  /** Books the same time again on the following weeks. Weeks where that time is taken are skipped and reported. */
  /** Books each extra service starting where the previous one ends. A service that does not fit is skipped and reported, never half-booked. */
  private async createCompanions(first: any, serviceIds: string[]): Promise<{ booked: string[]; skipped: string[] }> {
    const groupId = first.groupId || randomBytes(8).toString('hex');
    if (!first.groupId) await this.bookingModel.updateOne({ _id: first._id }, { $set: { groupId } });
    const booked: string[] = []; const skipped: string[] = [];
    let start = first.endTime as string;
    for (const id of [...new Set(serviceIds.map(String))].slice(0, 3)) {
      if (id === String(first.serviceId)) continue;
      // eslint-disable-next-line no-await-in-loop
      const svc: any = await this.serviceModel.findOne({ _id: id, storeId: first.storeId, status: 'active', isDelete: false });
      if (!svc || svc.paymentMode !== 'pay_later') { skipped.push(svc?.name ?? 'Unknown service'); continue; }
      const locationType = svc.locationTypes.includes(first.locationType) ? first.locationType : svc.locationTypes[0];
      // eslint-disable-next-line no-await-in-loop
      // The slot grid has gaps (buffers), so take the first free slot that starts right after the previous one (within an hour).
      const slot = await this.nextSlotAfter(svc, new Date(first.date), start, first.providerId);
      if (!slot || (locationType === 'customer_address' && !first.serviceAddress)) { skipped.push(svc.name); continue; }
      try {
        const copy = first.toObject ? first.toObject() : { ...first };
        for (const k of ['_id', 'createdAt', 'updatedAt', '__v', 'seriesId']) delete copy[k];
        // The extra service has its own price for that day and time (weekend, evening...).
        const companionQuote = await this.priceWithRules(svc, Number(svc.price) || 0, new Date(first.date).toISOString().slice(0, 10), String(slot.startTime ?? start));
        const companionPrice = companionQuote.total;
        // eslint-disable-next-line no-await-in-loop
        await this.bookingModel.create({
          ...copy, serviceId: String(svc._id), startTime: slot.startTime ?? start, endTime: slot.endTime, providerId: slot.providerId ?? null, providerIds: (slot as any).providerIdsChosen ?? [], resourceId: (slot as any).resourceId ?? null, locationType, groupId,
          price: companionPrice, currency: svc.currency, balanceDue: companionPrice, amountPaid: 0, priceAdjustments: companionQuote.adjustments, couponId: null, couponCode: null, couponDiscount: 0, rooms: [], addons: [], answers: [], partySize: 1, reminderSentAt: null, followUpSentAt: null,
          status: 'confirmed', providerChargeId: null, policyAcceptedAt: null,
        });
        booked.push(svc.name);
        start = slot.endTime;
      } catch { skipped.push(svc.name); }
    }
    return { booked, skipped };
  }

  /** First free slot that starts at or after  (HH:mm) but not more than an hour later. */
  private async nextSlotAfter(service: any, date: Date, after: string, preferProviderId?: string | null) {
    const mins = (t: string) => { const [h, m] = t.split(':').map((n) => parseInt(n, 10)); return h * 60 + m; };
    if (!this.slots) return this.pickSlot(service, date, after, { preferProviderId, skipNotice: true });
    const from = mins(after);
    const list = (await this.slots.slots(service, date, { skipNotice: true } as any)).filter((x) => mins(x.startTime) >= from && mins(x.startTime) - from <= 60).sort((x, y) => mins(x.startTime) - mins(y.startTime));
    const hit = list[0];
    if (!hit) return null;
    return this.slots.findSlot(service, date, hit.startTime, { preferProviderId, skipNotice: true } as any);
  }

  /**
   * A customer (signed in or not) attaches a file to a booking question. Only possible while this store has an active service that
   * really asks for a file, so the seller decides whether uploads exist at all; the file goes to private storage.
   */
  async uploadIntakeFile(storeId: string, file: Express.Multer.File | undefined) {
    if (!this.upload) throw new BadRequestException('File upload is not available.');
    const asks = await this.serviceModel.exists({ storeId: String(storeId), status: 'active', isDelete: false, 'questions.type': 'file' });
    if (!asks) throw new BadRequestException('This store does not take attached files.');
    assertIntakeFile(file);
    const up = await this.upload.uploadPrivateFile(file as Express.Multer.File, intakeFolder(String(storeId)));
    return { success: true, data: { id: up.publicId, name: String(file!.originalname).slice(0, 80), t: String(up.mimeType).startsWith('image/') ? 'image' : 'raw', size: up.fileSize } };
  }

  /** Short-lived signed link for the seller to open a file the customer attached (only files that belong to this very booking). */
  async intakeFileUrl(sellerId: string, storeId: string, bookingId: string, fileId: string) {
    const booking = await this.verifySellerBooking(sellerId, storeId, bookingId);
    let ref: any = null;
    for (const a of (booking as any).answers ?? []) {
      try { const list = JSON.parse(String(a.answer)); if (Array.isArray(list)) ref = list.find((f: any) => f?.id === fileId) ?? ref; } catch { /* a plain text answer */ }
    }
    if (!ref || !this.upload) throw new NotFoundException('File not found');
    return { success: true, data: { url: this.upload.generateSignedUrl(ref.id, ref.t === 'image' ? 'image' : 'raw', 120, ref.name), expiresInSeconds: 120 } };
  }

  /** The booking a signed manage link points at (used for reviews). */
  async bookingForToken(token: string) { return this.bookingFromToken(token); }
  /** A booking of this signed-in customer. */
  async bookingForBuyer(buyerId: string, id: string, storeId?: string) { return this.verifyMyBooking(buyerId, id, storeId); }

  private async createRepeats(first: any, service: any, weeks: number, every?: string): Promise<{ booked: string[]; skipped: string[] }> {
    const count = Math.min(12, Math.max(2, Math.floor(weeks)));
    const seriesId = first.seriesId || randomBytes(8).toString('hex');
    if (!first.seriesId) await this.bookingModel.updateOne({ _id: first._id }, { $set: { seriesId } });
    const booked: string[] = [];
    const skipped: string[] = [];
    const base = new Date(first.date);
    for (let i = 1; i < count; i++) {
      const d = repeatDate(base, i, every);
      const iso = d.toISOString().slice(0, 10);
      // eslint-disable-next-line no-await-in-loop
      const slot = await this.pickSlot(service, d, first.startTime, { preferProviderId: first.providerId, partySize: first.partySize || 1, skipNotice: first.createdBy === 'seller' });
      if (!slot) { skipped.push(iso); continue; }
      try {
        const copy = first.toObject ? first.toObject() : { ...first };
        for (const k of ['_id', 'createdAt', 'updatedAt', '__v']) delete copy[k];
        // eslint-disable-next-line no-await-in-loop
        // Every date is priced on its own (a weekend repeat costs the weekend price); a code or certificate is used once, by the first booking.
        const money = await this.repeatMoney(first, service, iso);
        const made: any = await this.bookingModel.create({ ...copy, ...money, couponId: null, couponCode: null, couponDiscount: 0, date: d, endTime: slot.endTime, providerId: slot.providerId ?? null, providerIds: (slot as any).providerIdsChosen ?? [], resourceId: (slot as any).resourceId ?? null, seriesId, reminderSentAt: null, status: 'confirmed', providerChargeId: null });
        if (Number(made?.amountPaid) > 0) await this.recordDirectBookingSale(made, Number(made.amountPaid), 'paid', false);
        booked.push(iso);
      } catch { skipped.push(iso); }
    }
    return { booked, skipped };
  }

  /** Price, adjustments and payment state of a repeat on `iso`: the first booking's price before rules, run through the rules of that date. */
  private async repeatMoney(first: any, service: any, iso: string): Promise<Record<string, unknown>> {
    if (!(Number(first.price) > 0) || first.packagePurchaseId) return {};
    const adjusted = (first.priceAdjustments ?? []).reduce((n: number, a: any) => n + (Number(a.amount) || 0), 0);
    const subtotal = this.round(Number(first.price) + Number(first.couponDiscount || 0) - adjusted);
    const quote = await this.priceWithRules(service, subtotal, iso, String(first.startTime));
    const paidInFull = Number(first.amountPaid) > 0 && Number(first.balanceDue) === 0;
    return { price: quote.total, priceAdjustments: quote.adjustments, amountPaid: paidInFull ? quote.total : Number(first.amountPaid) || 0, balanceDue: paidInFull ? 0 : this.round(quote.total - (Number(first.amountPaid) || 0)) };
  }

  /** The owner books a client who phoned or walked in: no account needed, the time must still be free, notice rules are skipped. */
  async sellerCreateBooking(sellerId: string, storeId: string, dto: SellerCreateBookingDto) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const service: any = await this.serviceModel.findOne({ _id: dto.serviceId, storeId, isDelete: false });
    if (!service) throw new NotFoundException('Service not found');
    const date = new Date(dto.date);
    if (isNaN(date.getTime())) throw new BadRequestException('Invalid date');
    const name = String(dto.customerName ?? '').trim().slice(0, 100);
    const email = String(dto.customerEmail ?? '').trim().toLowerCase().slice(0, 200);
    const phone = String(dto.customerPhone ?? '').trim().slice(0, 30);
    if (!name) throw new BadRequestException("Enter the client's name.");
    if (!email && !phone) throw new BadRequestException('Enter an email or a phone number so you can find this client again.');
    const sellerOptions: any[] = (service as any).priceOptions ?? [];
    const sellerPick = sellerOptions.length ? priceLinesFor(sellerOptions, (dto as any).options) : null;
    const party = sellerPick ? sellerPick.people : Math.max(1, Math.floor(Number(dto.partySize) || 1));
    if (party > Math.max(1, Number(service.maxPartySize) || 1)) throw new BadRequestException('This service cannot take that many people in one booking.');
    const locationType = dto.locationType ?? service.locationTypes[0];
    if (!locationType || !service.locationTypes.includes(locationType)) throw new BadRequestException('Choose where the appointment happens.');
    const slot = await this.pickSlot(service, date, dto.startTime, { providerId: dto.providerId || null, skipNotice: true, partySize: party });
    if (!slot) throw new BadRequestException('That time is not free. Pick another time or person.');
    const answers = answersFor(service.questions, dto.answers, { skipRequired: true });
    const people = personDetailsFor((service as any).personQuestions, (dto as any).people, party, { skipRequired: true });
    const addons = pickAddons(service.addons, dto.addonIds);
    const sellerAddons = addons.reduce((sum, a) => sum + a.price, 0);
    const sellerRooms = roomsFor((service as any).roomTypes, (dto as any).rooms, party);
    const sellerArea = locationType === 'customer_address' && service.serviceAreas?.length ? matchServiceArea(service.serviceAreas, dto.serviceAddress) : null;
    if (locationType === 'customer_address' && service.serviceAreas?.length && !sellerArea) throw new BadRequestException('That address is outside the areas you serve. Add the area to the service first.');
    const sellerSubtotal = this.round((sellerPick ? sellerPick.base + sellerAddons * party : (service.price + sellerAddons) * party) + sellerRooms.extra + (sellerArea?.travelFee ?? 0));
    const sellerQuote = await this.priceWithRules(service, sellerSubtotal, new Date(date).toISOString().slice(0, 10), String(dto.startTime));
    let price = sellerQuote.total;
    // A code the owner typed for the client (a discount, or a gift certificate the client brought).
    const sellerCoupon = dto.couponCode && this.coupons ? await this.coupons.redeem(storeId, dto.couponCode, String(service._id), price) : null;
    if (sellerCoupon) price = this.round(price - sellerCoupon.couponDiscount);

    // A client who already has an account in this store keeps one history. A client with an email becomes a real customer of the
    // store (same rule as "Create customer" and draft orders: a password-less account + a customer profile), so they show in
    // Customers, can be tagged, e-mailed and found later. Only a client with just a phone number stays a walk-in.
    const users: any = (this.db.repositories as any).userModel;
    // A client with only a phone number is matched by that number, and gets a placeholder login address (`.invalid`, never mailed,
    // hidden in the Customers list) so they are still a customer of the store.
    const phoneDigits = phone.replace(/\D/g, '');
    const hasEmail = !!email && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 254;
    const loginEmail = hasEmail ? email : (phoneDigits.length >= 6 ? `phone-${phoneDigits}@walkin.invalid` : '');
    const existing = (loginEmail || email) && users?.findOne
      ? await users.findOne({ $or: [{ email: loginEmail || email }, ...(phone && !hasEmail ? [{ phone }] : [])], storeId: String(storeId), isDelete: { $ne: true } }).select('_id').lean()
      : null;
    let buyerId = existing ? String(existing._id) : '';
    if (!buyerId && loginEmail && users?.create) {
      try {
        const made: any = await users.create({ name, email: loginEmail, phone: phone || undefined, storeId: String(storeId), role: 'user', isVerified: false, status: 'active' });
        buyerId = String(made._id);
      } catch { buyerId = ''; /* e.g. a parallel request just created it: fall back to a walk-in id */ }
    }
    if (buyerId && /^[a-f0-9]{24}$/i.test(buyerId)) {
      const metas: any = (this.db.repositories as any).storeCustomerMetaModel;
      try {
        await metas?.updateOne(
          { storeId: String(storeId), userId: buyerId },
          { $setOnInsert: { storeId: String(storeId), userId: buyerId, tags: [], notes: '', isArchived: false, marketingOptIn: false } },
          { upsert: true },
        );
      } catch { /* the customer profile is a convenience: never block the booking */ }
    }
    if (!buyerId) buyerId = `walkin:${randomBytes(6).toString('hex')}`;
    const clientKey = BookingClientsService.keyOf({ buyerId, customerEmail: email, customerPhone: phone });

    const sellerAgent = await this.agents?.resolveCode(storeId, (dto as any).agentCode);
    let booking: any;
    try {
      booking = await this.bookingModel.create({
        ...(sellerAgent ?? {}),
        ...(sellerCoupon ?? {}),
        serviceId: String(service._id), sellerId: service.sellerId, storeId, buyerId, date, startTime: dto.startTime, endTime: slot.endTime,
        locationType, serviceAddress: dto.serviceAddress ?? null, meetingLink: locationType === 'virtual' ? service.meetingUrl ?? null : null,
        price, currency: service.currency, paymentProvider: 'pay_later', status: 'confirmed', buyerNote: dto.note ?? null,
        partySize: party, addons, priceLines: sellerPick?.lines ?? [], priceAdjustments: sellerQuote.adjustments, rooms: sellerRooms.lines, areaName: sellerArea?.name ?? null, travelFee: sellerArea?.travelFee ?? 0, arrivalWindowEnd: arrivalWindowEnd(dto.startTime, Number(service.arrivalWindowMinutes) || 0), people, answers, customerName: name, customerEmail: email || null, customerPhone: phone || null, clientKey, hasSensitive: hasSensitiveAnswers(answers as any, people as any),
        createdBy: 'seller', providerId: slot.providerId ?? null, providerIds: (slot as any).providerIdsChosen ?? [], resourceId: (slot as any).resourceId ?? null, amountPaid: dto.paid ? price : 0, balanceDue: dto.paid ? 0 : price,
      });
    } catch (err: any) {
      if (sellerCoupon) await this.coupons!.release(sellerCoupon).catch(() => undefined);
      if (err?.code === 11000) throw new ConflictException('This client already has a booking at that time.');
      throw err;
    }
    // Paid in full when the seller made the booking: it counts in Finance like any other direct (cash / transfer) sale.
    if (dto.paid) await this.recordDirectBookingSale(booking, price, 'paid', false);
    if (email) void this.mailer?.send('booking_confirmed', booking, service);
    else void this.mailer?.syncCalendar?.(booking, service);
    const repeats = dto.repeatWeeks && dto.repeatWeeks > 1 ? await this.createRepeats(booking, service, dto.repeatWeeks, (dto as any).repeatEvery) : undefined;
    return { success: true, data: { booking, repeats } };
  }

  /** Cancels every FUTURE appointment of the same weekly series (the seller stops a recurring client). */
  async cancelSeries(sellerId: string, storeId: string, id: string, reason?: string) {
    const first = await this.verifySellerBooking(sellerId, storeId, id);
    if (!first.seriesId) throw new BadRequestException('This booking is not part of a weekly series.');
    const today = storeToday(await loadStoreClock(this.db.repositories.storeModel, storeId));
    const rows = await this.bookingModel.find({ storeId, seriesId: first.seriesId, status: { $in: ['pending_payment', 'confirmed'] }, date: { $gte: today } });
    const svc: any = await this.serviceModel.findById(first.serviceId).select('name').lean();
    for (const b of rows) {
      b.balanceDue = 0;
      // eslint-disable-next-line no-await-in-loop
      await this.releaseBookingSlot(b, 'cancelled_by_seller', reason);
      void this.mailer?.send('booking_cancelled', b, svc, reason);
    }
    return { success: true, message: `${rows.length} appointment(s) cancelled`, data: { cancelled: rows.length } };
  }

  /**
   * Door check-in by the code the customer shows. One atomic update sets `checkedInAt`, so two scanners admit a booking once.
   * Cancelled / unpaid / no-show bookings are refused with 'void'; a second scan answers 'already_used' with the first time.
   */
  async checkIn(sellerId: string, storeId: string, rawCode: string, by: string, providerId?: string | null) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const code = normalizeCheckInCode(rawCode);
    if (!/^BK-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) return { success: true, data: { result: 'not_found' as CheckInOutcome } };
    const filter: any = { storeId, checkInCode: code };
    const found: any = await this.bookingModel.findOne(filter).lean();
    if (!found) return { success: true, data: { result: 'not_found' as CheckInOutcome } };
    if (providerId && String(found.providerId || '') !== String(providerId)) throw new ForbiddenException('This appointment belongs to someone else.');
    const svc: any = await this.serviceModel.findById(found.serviceId).select('name').lean();
    const view = (b: any) => ({
      id: String(b._id), serviceName: svc?.name ?? null, date: b.date, startTime: b.startTime, endTime: b.endTime,
      customerName: b.customerName ?? null, partySize: b.partySize ?? 1, balanceDue: b.balanceDue ?? 0, currency: b.currency ?? null, checkedInAt: b.checkedInAt ?? null,
    });
    if (!checkInStatusAllowed(found.status)) return { success: true, data: { result: 'void' as CheckInOutcome, status: found.status, booking: view(found) } };
    const claimed: any = await this.bookingModel.findOneAndUpdate(
      { _id: found._id, storeId, checkedInAt: null, status: { $in: ['confirmed', 'completed'] } },
      { $set: { checkedInAt: new Date(), checkedInBy: by } },
      { new: true },
    ).lean();
    if (!claimed) {
      const again: any = await this.bookingModel.findById(found._id).lean();
      return { success: true, data: { result: 'already_used' as CheckInOutcome, booking: view(again ?? found) } };
    }
    return { success: true, data: { result: 'ok' as CheckInOutcome, booking: view(claimed) } };
  }

  /** The door staff admitted the wrong person: put the booking back to "not arrived". */
  async undoCheckIn(sellerId: string, storeId: string, id: string) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    if (!booking.checkedInAt) throw new BadRequestException('This booking is not checked in.');
    booking.checkedInAt = null;
    booking.checkedInBy = null;
    await booking.save();
    return { success: true, message: 'Check-in undone', data: { id: String(booking._id) } };
  }

  /** Old bookings made before check-in codes existed get theirs the first time they are asked for. */
  async ensureCheckInCode(booking: any): Promise<string> {
    if (booking.checkInCode) return booking.checkInCode;
    for (let i = 0; i < 5; i++) {
      const code = generateCheckInCode();
      const res = await this.bookingModel.updateOne({ _id: booking._id, checkInCode: null }, { $set: { checkInCode: code } });
      if (res.modifiedCount) { booking.checkInCode = code; return code; }
      const fresh: any = await this.bookingModel.findById(booking._id).select('checkInCode').lean();
      if (fresh?.checkInCode) { booking.checkInCode = fresh.checkInCode; return fresh.checkInCode; }
    }
    return '';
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
    const svc: any = await this.serviceModel.findById(booking.serviceId).select('noShowFeePercent').lean();
    const due = feeAfterMiss(booking.price, svc?.noShowFeePercent ?? 0, booking.amountPaid ?? 0);
    booking.balanceDue = due; // what the client still owes after missing it (0 when no fee is set)
    booking.feeDue = due > 0;
    booking.status = 'no_show';
    await booking.save();
    return { success: true, message: 'Marked as no-show', data: booking };
  }

  /** The seller collected the rest of the price (deposit balance or pay-at-appointment). */
  async markBalancePaid(sellerId: string, storeId: string, id: string) {
    const booking = await this.verifySellerBooking(sellerId, storeId, id);
    if (!['confirmed', 'completed'].includes(booking.status)) throw new BadRequestException(`Cannot do this for a booking with status "${booking.status}"`);
    if (!(booking.balanceDue > 0)) throw new BadRequestException('Nothing is left to collect for this booking.');
    const collected = Number(booking.balanceDue);
    booking.amountPaid = this.round((booking.amountPaid ?? 0) + collected);
    booking.balanceDue = 0;
    // The scheduled balance payment (if any) is settled too, so it stops being chased and shows as paid.
    for (const p of (booking as any).payments ?? []) {
      if (p.kind === 'balance' && ['awaiting', 'submitted', 'rejected'].includes(p.status)) { p.status = 'paid'; p.paidAt = new Date(); p.paidVia = 'seller'; }
      // The seller collected everything: requests sent to group members are no longer needed.
      if (p.kind === 'share' && ['awaiting', 'submitted', 'rejected'].includes(p.status)) p.status = 'void';
    }
    await booking.save();
    await this.recordDirectBookingSale(booking, collected, 'balance', false);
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
      this.serviceModel.findById(booking.serviceId).select('name cancellationWindowHours cancellationTiers durationMinutes').lean(),
      this.storeModel.findById(booking.storeId).select('name timezone country').lean(),
    ]);
    const providerName = booking.providerId && this.slots ? (await this.slots.providerNames([booking.providerId]))[booking.providerId] ?? null : null;
    let canChange = ['confirmed', 'pending_payment'].includes(booking.status);
    if (canChange) { try { await this.assertWithinCancellationWindow(booking, (service as any)?.cancellationWindowHours ?? 24); } catch { canChange = false; } }
    // With cancellation tiers a booking can always be cancelled (the price of it depends on the time left); moving it still follows the window.
    const canCancel = ['confirmed', 'pending_payment'].includes(booking.status) && (((service as any)?.cancellationTiers?.length ?? 0) > 0 || canChange);
    const b: any = booking.toObject();
    const checkInCode = ['confirmed', 'completed'].includes(booking.status) ? await this.ensureCheckInCode(booking) : null;
    return {
      success: true,
      data: {
        canCancel, checkInCode, checkedInAt: b.checkedInAt ?? null,
        id: String(booking._id), storeId: booking.storeId, serviceId: booking.serviceId, departureId: (booking as any).departureId ?? null, storeName: (store as any)?.name ?? '',
        timeZone: resolveStoreTimeZone(store as any),
        serviceName: (service as any)?.name ?? 'Appointment', durationMinutes: (service as any)?.durationMinutes ?? null, providerName,
        date: b.date, startTime: b.startTime, endTime: b.endTime, status: b.status, locationType: b.locationType,
        meetingLink: b.meetingLink ?? null, price: b.price, currency: b.currency, amountPaid: b.amountPaid ?? 0, balanceDue: b.balanceDue ?? 0,
        cancellationWindowHours: (service as any)?.cancellationWindowHours ?? 24, canChange,
        cancellationTiers: (service as any)?.cancellationTiers ?? [],
        holdExpiresAt: b.holdExpiresAt ?? null, refundDue: b.refundDue ?? 0,
        arrivalWindowEnd: b.arrivalWindowEnd ?? null, travelFee: b.travelFee ?? 0, jobStatus: b.jobStatus ?? null,
        payments: publicPayments(b.payments),
      },
    };
  }

  async manageCancel(token: string, reason?: string) {
    const booking = await this.bookingFromToken(token);
    return this.cancelMyBooking(booking.buyerId, String(booking._id), reason, booking.storeId);
  }

  /**
   * Moves a trip / class booking to another date of the same service. A customer may only move to a date that costs exactly what they
   * already pay (same price, rules included); the seller may move anyone and the agreed price stays. Seats are checked on the new date;
   * if two people race for the last seats the later move is undone.
   */
  async moveToDeparture(booking: any, service: any, departureId: string | undefined, bySeller: boolean) {
    if (!['confirmed', 'pending_payment'].includes(booking.status) || (!bySeller && booking.status !== 'confirmed')) {
      throw new BadRequestException(`Cannot move a booking with status "${booking.status}"`);
    }
    if (!this.departures) throw new BadRequestException('Dated bookings are not available right now.');
    if (!departureId) throw new BadRequestException('Choose the new date.');
    if (String(departureId) === String(booking.departureId)) throw new BadRequestException('The booking is already on that date.');
    const party = Math.max(1, Number(booking.partySize) || 1);
    const target: any = await this.departures.assertBookable(service, departureId, party);
    const oldDep: any = await (this.departures as any).model.findById(booking.departureId).lean();
    if (!bySeller) {
      // Same price or no move: base price of the new date, then the same price rules the booking went through.
      const options: any[] = service.priceOptions ?? [];
      const unitOf = (d: any) => (d && typeof d.price === 'number' ? d.price : service.price);
      const preRules = this.round(Number(booking.price) - (booking.priceAdjustments ?? []).reduce((n: number, a: any) => n + Number(a.amount || 0), 0));
      const subtotal = options.length ? preRules : this.round(preRules + party * (unitOf(target) - unitOf(oldDep)));
      const day = new Date(target.date).toISOString().slice(0, 10);
      const q = await this.priceWithRules(service, subtotal, day, target.startTime);
      if (Math.abs(q.total - Number(booking.price)) > 0.01) {
        throw new BadRequestException(`That date costs ${q.total} (you pay ${booking.price}). You can only move to a date with the same price. Cancel and book it again if you prefer.`);
      }
    }
    const old = { departureId: booking.departureId, date: booking.date, startTime: booking.startTime, endTime: booking.endTime, endDate: booking.endDate };
    const delta = new Date(target.date).getTime() - new Date(old.date).getTime();
    const moved = await this.bookingModel.updateOne(
      { _id: booking._id, departureId: old.departureId, status: booking.status },
      { $set: { departureId: String(target._id), date: target.date, startTime: target.startTime, endTime: target.startTime, endDate: target.endDate ?? null, reminderSentAt: null, ...(booking.balanceDueAt ? { balanceDueAt: new Date(new Date(booking.balanceDueAt).getTime() + delta) } : {}) } },
    );
    if (!moved.modifiedCount) throw new ConflictException('This booking just changed. Please refresh and try again.');
    if (await this.departures.isOverbooked(String(target._id), String(booking._id))) {
      await this.bookingModel.updateOne({ _id: booking._id }, { $set: { departureId: old.departureId, date: old.date, startTime: old.startTime, endTime: old.endTime, endDate: old.endDate ?? null } });
      throw new ConflictException('Someone just took the last seats on that date. Please choose another.');
    }
    const fresh: any = await this.bookingModel.findById(booking._id);
    void this.notifySeller(fresh, 'moved');
    this.notificationsService.notify({
      recipientId: fresh.buyerId, recipientRole: 'user', type: NOTIFICATION_TYPES.BOOKING_RESCHEDULED, title: 'Booking moved',
      body: `Your booking for "${service.name}" was moved to ${new Date(fresh.date).toDateString()} at ${fresh.startTime}.`, data: { bookingId: String(fresh._id) },
    }).catch(() => {});
    void this.mailer?.send('booking_confirmed', fresh, service as any);
    return { success: true, message: 'Booking moved', data: fresh };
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

    const clock = await loadStoreClock(this.db.repositories.storeModel, storeId);
    const { dayStart: todayStart, dayEnd: todayEnd } = this.dayBounds(storeToday(clock));
    const thisMonthStart = storeStartOfMonth(clock);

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
    // Narrowed by date to keep the candidate set small. `date` is UTC midnight of the store's local day, so a store ahead of UTC can
    // finish a booking before that UTC midnight: look one day ahead, the exact end is checked per store zone below.
    const candidates = await this.bookingModel.find({ status: 'confirmed', date: { $lte: new Date(now.getTime() + 86_400_000) } }).select('date endTime storeId').lean();

    const idsToComplete: string[] = [];
    const zones = new Map<string, string>();
    for (const b of candidates as any[]) {
      // eslint-disable-next-line no-await-in-loop
      const end = await this.instantOf(b, String(b.endTime), zones);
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
    const smsOn = new Map<string, boolean>();
    const storeNames = new Map<string, string>();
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
      if (!String(b.buyerId).startsWith('walkin:')) await this.notificationsService.notify({
        recipientId: b.buyerId,
        recipientRole: 'user',
        type: NOTIFICATION_TYPES.BOOKING_REMINDER,
        title: 'Upcoming booking reminder',
        body: `Reminder: your booking for "${service?.name ?? 'your service'}" is on ${new Date(b.date).toDateString()} at ${b.startTime}.`,
        data: { bookingId: b._id.toString() },
      }).catch(() => {});
      void this.mailer?.send('booking_reminder', b, service);
      // WhatsApp too, when the store connected its own number and switched this message on (needs an approved template).
      if (b.customerPhone && this.moduleRef) {
        void this.moduleRef.get(WhatsAppSenderService, { strict: false }).sendOrderTemplate(String(b.storeId), String(b.customerPhone), '', 'en_US', undefined, 'booking_reminder', {
          customer_name: b.customerName ?? '', service_name: service?.name ?? '', appointment_date: new Date(b.date).toISOString().slice(0, 10), appointment_time: b.startTime,
        }).catch((e: any) => this.logger.warn(`Booking WhatsApp reminder failed: ${e?.message}`));
      }
      // SMS too, when the seller switched it on and connected their own SMS gateway (nothing is sent otherwise).
      if (b.customerPhone && this.moduleRef && this.bookingSettings) {
        // eslint-disable-next-line no-await-in-loop
        if (smsOn.get(b.storeId) === undefined) smsOn.set(b.storeId, !!(await this.bookingSettings.get(String(b.storeId)).catch(() => null))?.smsReminders);
        if (smsOn.get(b.storeId)) {
          // eslint-disable-next-line no-await-in-loop
          if (!storeNames.has(b.storeId)) storeNames.set(b.storeId, String(((await this.storeModel.findById(b.storeId).select('name').lean()) as any)?.name ?? ''));
          const when = `${new Date(b.date).toISOString().slice(0, 10)} ${b.startTime}`;
          const text = `${storeNames.get(b.storeId) || 'Reminder'}: your appointment for ${service?.name ?? 'your service'} is on ${when}.`.slice(0, 300);
          void this.moduleRef.get(SmsGatewayService, { strict: false }).sendTransactional(String(b.storeId), String(b.customerPhone), text)
            .then((r: any) => { if (!r?.success) this.logger.warn(`Booking SMS reminder not sent: ${r?.error}`); })
            .catch((e: any) => this.logger.warn(`Booking SMS reminder failed: ${e?.message}`));
        }
      }
      sent++;
    }

    return { sent };
  }
}
