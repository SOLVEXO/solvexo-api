/* eslint-disable prettier/prettier */
import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { ServiceResource, ServiceResourceDocument } from './schemas/service-resource.schema';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { computeAvailableSlots } from './utils/slot-calculator.util';
import { BookingSlotsService } from './booking-slots.service';
import { Optional } from '@nestjs/common';
import { sanitizeQuestions, sanitizeAddons } from './utils/service-extras.util';
import { sanitizePriceOptions } from './utils/price-options.util';
import { sanitizePersonQuestions } from './utils/person-details.util';
import { normalizePriceRules } from './utils/pricing.util';
import { normalizeBulletList, normalizeItinerary } from './utils/tour-content.util';
import { normalizeCancellationTiers } from './utils/cancellation-tiers.util';
import { snapshotPaymentInstructions } from '../common/payment-instructions.util';
import { sanitizeRoomTypes } from './utils/room-types.util';
import { cleanMeetingUrl } from './utils/staff-assign.util';
import { normalizeServiceAreas } from './utils/field-service.util';
import { normalizeRentalInput } from './utils/rental.util';
import { resolveStoreTimeZone } from '../common/store-timezone.util';
import { CreateServiceDto } from './dto/create-service.dto';
import { UpdateServiceDto } from './dto/update-service.dto';
import { UpdateAvailabilityDto } from './dto/update-availability.dto';
import { CreatePackageDto } from './dto/create-package.dto';
import { UpdatePackageDto } from './dto/update-package.dto';

/**
 * CRUD + buyer-facing browse/detail/slots for the Bookings domain's catalog
 * side (BookableService / ServiceAvailability / ServicePackage). Booking
 * lifecycle (book/cancel/reschedule/etc.) lives in `BookingsService` — split
 * purely to keep each file a manageable size, same reasoning as
 * Subscriptions splitting plans/subscribers out of one giant service.
 */
@Injectable()
export class BookableServicesService {
  constructor(private readonly db: DatabaseService, @Optional() private readonly engine?: BookingSlotsService, @Optional() @InjectModel(ServiceResource.name) private readonly resourceModel?: Model<ServiceResourceDocument>) {}

  // ── Shorthand getters ────────────────────────────────────────────────────
  private get serviceModel()      { return this.db.repositories.bookableServiceModel; }

  /** Every resource id must be a live room/equipment of THIS store. */
  private async cleanResourceIds(storeId: string, ids?: string[]): Promise<string[]> {
    const unique = [...new Set((ids ?? []).map(String))];
    if (!unique.length) return [];
    if (!this.resourceModel) return [];
    const ok = await this.resourceModel.countDocuments({ _id: { $in: unique }, storeId, isDelete: false });
    if (ok !== unique.length) throw new BadRequestException('One of the chosen rooms or equipment does not belong to this store.');
    return unique;
  }
  private get availabilityModel() { return this.db.repositories.serviceAvailabilityModel; }
  private get packageModel()      { return this.db.repositories.servicePackageModel; }
  private get bookingModel()      { return this.db.repositories.bookingModel; }
  private get storeModel()        { return this.db.repositories.storeModel; }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private async verifyStoreOwnership(sellerId: string, storeId: string) {
    return verifyStoreOwnershipOrForbidden(this.storeModel, storeId, sellerId);
  }

  private async verifyServiceInStore(storeId: string, serviceId: string) {
    const service = await this.serviceModel.findOne({ _id: serviceId, storeId, isDelete: false });
    if (!service) throw new NotFoundException('Service not found');
    return service;
  }

  private slugify(name: string): string {
    const base = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-+|-+$)/g, '');
    return base || 'service';
  }

  private async uniqueSlug(storeId: string, name: string): Promise<string> {
    const base = this.slugify(name);
    let slug = base;
    let suffix = 1;
    // eslint-disable-next-line no-await-in-loop
    while (await this.serviceModel.exists({ storeId, slug })) {
      slug = `${base}-${suffix++}`;
    }
    return slug;
  }

  /**
   * A service that asks an advance (paid at the appointment + a deposit) tells the customer where to send it. Without the seller's
   * payment details the customer would be asked for money with nowhere to send it, so the service cannot be saved like that.
   */
  private async assertAdvanceHasPaymentDetails(storeId: string, paymentMode: string, depositPercent: number) {
    if (paymentMode !== 'pay_later' || !(Number(depositPercent) > 0)) return;
    const details = await snapshotPaymentInstructions(this.db, storeId);
    if (!details.length) {
      throw new BadRequestException('Add your bank or wallet details in your payment settings first. An advance needs somewhere to be sent.');
    }
  }

  private assertLocationConsistency(locationTypes: string[], inPersonAddress: any) {
    if (locationTypes.includes('in_person') && !inPersonAddress) {
      throw new BadRequestException('inPersonAddress is required when locationTypes includes "in_person"');
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SELLER — SERVICES (store-scoped)
  // ═══════════════════════════════════════════════════════════════════════════

  async createService(sellerId: string, storeId: string, dto: CreateServiceDto) {
    await this.verifyStoreOwnership(sellerId, storeId);
    this.assertLocationConsistency(dto.locationTypes, dto.inPersonAddress);

    const slug = await this.uniqueSlug(storeId, dto.name);

    const isFree = dto.price === 0 && !(dto.priceOptions ?? []).some((o: any) => Number(o?.price) > 0);
    const paymentMode = isFree ? 'pay_later' : (dto.paymentMode ?? 'online');
    const depositPercent = isFree ? 0 : (dto.depositPercent ?? 0);
    await this.assertAdvanceHasPaymentDetails(storeId, paymentMode, depositPercent);

    const service = await this.serviceModel.create({
      sellerId,
      storeId,
      name: dto.name,
      slug,
      description: dto.description ?? '',
      images: dto.images ?? [],
      categoryId: dto.categoryId ?? null,
      durationMinutes: dto.durationMinutes,
      price: dto.price,
      currency: dto.currency ?? 'USD',
      capacityPerSlot: dto.capacityPerSlot ?? 1,
      cancellationWindowHours: dto.cancellationWindowHours ?? 24,
      locationTypes: dto.locationTypes,
      inPersonAddress: dto.inPersonAddress ?? null,
      paymentMode,
      reminderHours: dto.reminderHours ?? 24,
      bufferMinutes: dto.bufferMinutes ?? 0,
      serviceAreas: normalizeServiceAreas((dto as any).serviceAreas),
      arrivalWindowMinutes: Math.min(480, Math.max(0, Math.floor(Number((dto as any).arrivalWindowMinutes) || 0))),
      assignment: (dto as any).assignment === 'round_robin' ? 'round_robin' : 'first',
      providersPerBooking: Math.min(4, Math.max(1, Math.floor(Number((dto as any).providersPerBooking) || 1))),
      meetingUrl: cleanMeetingUrl((dto as any).meetingUrl),
      travelMinutes: dto.travelMinutes ?? 0,
      resourceIds: await this.cleanResourceIds(storeId, dto.resourceIds),
      minNoticeHours: dto.minNoticeHours ?? 0,
      maxAdvanceDays: dto.maxAdvanceDays ?? 90,
      depositPercent,
      advanceHoldHours: dto.advanceHoldHours ?? 24,
      balanceDueDaysBefore: dto.balanceDueDaysBefore ?? 0,
      cancellationTiers: normalizeCancellationTiers(dto.cancellationTiers),
      priceRules: normalizePriceRules((dto as any).priceRules),
      itinerary: normalizeItinerary(dto.itinerary),
      included: normalizeBulletList(dto.included),
      excluded: normalizeBulletList(dto.excluded),
      questions: sanitizeQuestions(dto.questions),
      addons: sanitizeAddons(dto.addons),
      bookingMode: dto.bookingMode === 'departures' ? 'departures' : dto.bookingMode === 'rental' ? 'rental' : 'slots',
      ...(dto.bookingMode === 'rental' ? normalizeRentalInput(dto as any) : {}),
      priceOptions: sanitizePriceOptions(dto.priceOptions),
      roomTypes: sanitizeRoomTypes((dto as any).roomTypes),
      personQuestions: sanitizePersonQuestions(dto.personQuestions),
      cancellationPolicy: (dto.cancellationPolicy ?? '').trim(),
      lateCancelPolicy: dto.lateCancelPolicy ?? 'block',
      noShowFeePercent: dto.noShowFeePercent ?? 0,
      maxPartySize: dto.maxPartySize ?? 1,
      status: dto.status ?? 'draft',
    });

    return { success: true, data: service };
  }

  /** A service is only actually bookable once it has at least one weekly-hours rule — surfaced to the seller as `hasAvailability` so an empty schedule (the default for a brand-new service) doesn't silently sit unbookable. */
  private async annotateAvailability<T extends { _id: any }>(services: T[]): Promise<(T & { hasAvailability: boolean })[]> {
    const serviceIds = services.map((s) => s._id.toString());
    const availabilities = await this.availabilityModel.find({ serviceId: { $in: serviceIds } }).select('serviceId weeklyRules').lean();
    const withRules = new Set(
      availabilities.filter((a: any) => (a.weeklyRules ?? []).length > 0).map((a: any) => a.serviceId),
    );
    return services.map((s) => ({ ...s, hasAvailability: withRules.has(s._id.toString()) }));
  }

  async listServices(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const services = await this.serviceModel.find({ storeId, isDelete: false }).sort({ createdAt: -1 }).lean();
    return { success: true, data: await this.annotateAvailability(services) };
  }

  async getService(sellerId: string, storeId: string, serviceId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const service = await this.verifyServiceInStore(storeId, serviceId);
    const [annotated] = await this.annotateAvailability([service.toObject()]);
    return { success: true, data: annotated };
  }

  async updateService(sellerId: string, storeId: string, serviceId: string, dto: UpdateServiceDto) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const service = await this.verifyServiceInStore(storeId, serviceId);

    if (dto.name !== undefined) service.name = dto.name;
    if (dto.description !== undefined) service.description = dto.description;
    if (dto.images !== undefined) service.images = dto.images;
    if (dto.categoryId !== undefined) service.categoryId = dto.categoryId ?? null;
    if (dto.durationMinutes !== undefined) service.durationMinutes = dto.durationMinutes;
    if (dto.price !== undefined) service.price = dto.price;
    if (dto.currency !== undefined) service.currency = dto.currency;
    if (dto.capacityPerSlot !== undefined) service.capacityPerSlot = dto.capacityPerSlot;
    if (dto.cancellationWindowHours !== undefined) service.cancellationWindowHours = dto.cancellationWindowHours;
    if (dto.locationTypes !== undefined) service.locationTypes = dto.locationTypes;
    if (dto.inPersonAddress !== undefined) service.inPersonAddress = dto.inPersonAddress ?? null;
    if (dto.status !== undefined) service.status = dto.status;
    if (dto.paymentMode !== undefined) service.paymentMode = dto.paymentMode;
    if (dto.reminderHours !== undefined) service.reminderHours = dto.reminderHours;
    if (dto.bufferMinutes !== undefined) service.bufferMinutes = dto.bufferMinutes;
    if ((dto as any).serviceAreas !== undefined) (service as any).serviceAreas = normalizeServiceAreas((dto as any).serviceAreas);
    if ((dto as any).arrivalWindowMinutes !== undefined) (service as any).arrivalWindowMinutes = Math.min(480, Math.max(0, Math.floor(Number((dto as any).arrivalWindowMinutes) || 0)));
    if ((dto as any).assignment !== undefined) (service as any).assignment = (dto as any).assignment === 'round_robin' ? 'round_robin' : 'first';
    if ((dto as any).providersPerBooking !== undefined) (service as any).providersPerBooking = Math.min(4, Math.max(1, Math.floor(Number((dto as any).providersPerBooking) || 1)));
    if ((dto as any).meetingUrl !== undefined) (service as any).meetingUrl = cleanMeetingUrl((dto as any).meetingUrl);
    if (dto.travelMinutes !== undefined) service.travelMinutes = dto.travelMinutes;
    if (dto.resourceIds !== undefined) service.resourceIds = await this.cleanResourceIds(String(service.storeId), dto.resourceIds);
    if (dto.minNoticeHours !== undefined) service.minNoticeHours = dto.minNoticeHours;
    if (dto.maxAdvanceDays !== undefined) service.maxAdvanceDays = dto.maxAdvanceDays;
    if (dto.depositPercent !== undefined) service.depositPercent = dto.depositPercent;
    if (dto.advanceHoldHours !== undefined) service.advanceHoldHours = dto.advanceHoldHours;
    if (dto.balanceDueDaysBefore !== undefined) service.balanceDueDaysBefore = dto.balanceDueDaysBefore;
    if (dto.cancellationTiers !== undefined) service.cancellationTiers = normalizeCancellationTiers(dto.cancellationTiers);
    if ((dto as any).priceRules !== undefined) (service as any).priceRules = normalizePriceRules((dto as any).priceRules);
    if (dto.itinerary !== undefined) (service as any).itinerary = normalizeItinerary(dto.itinerary);
    if (dto.included !== undefined) (service as any).included = normalizeBulletList(dto.included);
    if (dto.excluded !== undefined) (service as any).excluded = normalizeBulletList(dto.excluded);
    if (dto.questions !== undefined) service.questions = sanitizeQuestions(dto.questions);
    if (dto.addons !== undefined) service.addons = sanitizeAddons(dto.addons);
    if (dto.bookingMode !== undefined) service.bookingMode = dto.bookingMode === 'departures' ? 'departures' : dto.bookingMode === 'rental' ? 'rental' : 'slots';
    if (service.bookingMode === 'rental' && (dto.bookingMode !== undefined || (dto as any).rentalUnits !== undefined || (dto as any).rentalMinDays !== undefined || (dto as any).rentalMaxDays !== undefined || (dto as any).rentalDeposit !== undefined)) {
      Object.assign(service, normalizeRentalInput({ rentalUnits: (dto as any).rentalUnits ?? (service as any).rentalUnits, rentalMinDays: (dto as any).rentalMinDays ?? (service as any).rentalMinDays, rentalMaxDays: (dto as any).rentalMaxDays ?? (service as any).rentalMaxDays, rentalDeposit: (dto as any).rentalDeposit ?? (service as any).rentalDeposit }));
    }
    if (dto.priceOptions !== undefined) service.priceOptions = sanitizePriceOptions(dto.priceOptions);
    if ((dto as any).roomTypes !== undefined) (service as any).roomTypes = sanitizeRoomTypes((dto as any).roomTypes);
    if (dto.personQuestions !== undefined) service.personQuestions = sanitizePersonQuestions(dto.personQuestions);
    if (dto.cancellationPolicy !== undefined) service.cancellationPolicy = dto.cancellationPolicy.trim();
    if (dto.lateCancelPolicy !== undefined) service.lateCancelPolicy = dto.lateCancelPolicy;
    if (dto.noShowFeePercent !== undefined) service.noShowFeePercent = dto.noShowFeePercent;
    if (dto.maxPartySize !== undefined) service.maxPartySize = dto.maxPartySize;
    if (service.price === 0 && !(service.priceOptions ?? []).some((o) => o.price > 0)) { service.paymentMode = 'pay_later'; service.depositPercent = 0; } // a free service has nothing to charge or to ask an advance for
    // With payment at the appointment a deposit is an ADVANCE the customer sends by transfer: the seller's payment details must exist.
    await this.assertAdvanceHasPaymentDetails(String(service.storeId), service.paymentMode, service.depositPercent);

    this.assertLocationConsistency(service.locationTypes, service.inPersonAddress);

    await service.save();
    const [annotated] = await this.annotateAvailability([service.toObject()]);
    return { success: true, data: annotated };
  }

  async archiveService(sellerId: string, storeId: string, serviceId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const service = await this.verifyServiceInStore(storeId, serviceId);
    service.isDelete = true;
    service.status = 'inactive';
    await service.save();
    return { success: true, message: 'Service deleted' };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SELLER — AVAILABILITY (one doc per service)
  // ═══════════════════════════════════════════════════════════════════════════

  async getAvailability(sellerId: string, storeId: string, serviceId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    await this.verifyServiceInStore(storeId, serviceId);
    const availability = await this.availabilityModel.findOne({ serviceId }).lean();
    return { success: true, data: availability ?? { serviceId, storeId, weeklyRules: [], exceptions: [] } };
  }

  async setAvailability(sellerId: string, storeId: string, serviceId: string, dto: UpdateAvailabilityDto) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const service = await this.verifyServiceInStore(storeId, serviceId);

    const availability = await this.availabilityModel.findOneAndUpdate(
      { serviceId },
      {
        $set: {
          serviceId,
          sellerId,
          storeId: service.storeId,
          weeklyRules: dto.weeklyRules,
          exceptions: (dto.exceptions ?? []).map((e) => ({
            date: new Date(e.date),
            type: e.type,
            customStart: e.customStart ?? null,
            customEnd: e.customEnd ?? null,
          })),
        },
      },
      { upsert: true, new: true },
    );

    // Days marked closed that already have appointments: the seller must move or cancel those (nothing is changed here).
    const conflicts: { date: string; count: number }[] = [];
    for (const e of dto.exceptions ?? []) {
      if (e.type !== 'closed') continue;
      const start = new Date(e.date);
      const end = new Date(start.getTime() + 24 * 3_600_000);
      // eslint-disable-next-line no-await-in-loop
      const count = await this.bookingModel.countDocuments({ serviceId, status: { $in: ['pending_payment', 'confirmed'] }, date: { $gte: start, $lt: end } });
      if (count > 0) conflicts.push({ date: start.toISOString().slice(0, 10), count });
    }

    return { success: true, data: availability, conflicts };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SELLER — PACKAGES (per service)
  // ═══════════════════════════════════════════════════════════════════════════

  async createPackage(sellerId: string, storeId: string, serviceId: string, dto: CreatePackageDto) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const service = await this.verifyServiceInStore(storeId, serviceId);

    const pkg = await this.packageModel.create({
      serviceId,
      sellerId,
      storeId,
      name: dto.name,
      sessionsCount: dto.sessionsCount,
      price: dto.price,
      currency: dto.currency ?? service.currency ?? 'USD',
      validityDays: dto.validityDays,
      paymentMode: dto.paymentMode ?? null,
      status: 'active',
    });

    return { success: true, data: pkg };
  }

  async listPackages(sellerId: string, storeId: string, serviceId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    await this.verifyServiceInStore(storeId, serviceId);
    const packages = await this.packageModel.find({ serviceId }).sort({ createdAt: -1 }).lean();
    return { success: true, data: packages };
  }

  private async verifyPackageInService(storeId: string, serviceId: string, packageId: string) {
    const pkg = await this.packageModel.findOne({ _id: packageId, serviceId, storeId });
    if (!pkg) throw new NotFoundException('Package not found');
    return pkg;
  }

  async updatePackage(sellerId: string, storeId: string, serviceId: string, packageId: string, dto: UpdatePackageDto) {
    await this.verifyStoreOwnership(sellerId, storeId);
    await this.verifyServiceInStore(storeId, serviceId);
    const pkg = await this.verifyPackageInService(storeId, serviceId, packageId);

    if (dto.name !== undefined) pkg.name = dto.name;
    if (dto.sessionsCount !== undefined) pkg.sessionsCount = dto.sessionsCount;
    if (dto.price !== undefined) pkg.price = dto.price;
    if (dto.currency !== undefined) pkg.currency = dto.currency;
    if (dto.validityDays !== undefined) pkg.validityDays = dto.validityDays;
    if (dto.paymentMode !== undefined) pkg.paymentMode = dto.paymentMode;
    if (dto.status !== undefined) pkg.status = dto.status;

    await pkg.save();
    return { success: true, data: pkg };
  }

  async archivePackage(sellerId: string, storeId: string, serviceId: string, packageId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    await this.verifyServiceInStore(storeId, serviceId);
    const pkg = await this.verifyPackageInService(storeId, serviceId, packageId);
    pkg.status = 'archived';
    await pkg.save();
    return { success: true, message: 'Package archived' };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // BUYER — PUBLIC BROWSE / DETAIL / SLOTS
  // ═══════════════════════════════════════════════════════════════════════════

  async browseServices(storeId: string) {
    const store = await this.storeModel.findById(storeId);
    if (!store || store.isDelete) throw new NotFoundException('Store not found');

    const services = await this.serviceModel
      .find({ storeId, status: 'active', isDelete: false })
      .sort({ createdAt: -1 })
      .lean();

    // The store's clock: the page needs it to put an appointment in the customer's calendar at the right hour.
    const timeZone = resolveStoreTimeZone(store as any);
    return { success: true, data: services.map((sv: any) => ({ ...sv, timeZone })) };
  }

  async getServiceDetail(storeId: string, serviceId: string) {
    const service = await this.serviceModel.findOne({ _id: serviceId, storeId, status: 'active', isDelete: false }).lean();
    if (!service) throw new NotFoundException('Service not found');

    const rawPackages = await this.packageModel.find({ serviceId, status: 'active' }).lean();
    // Tells the page whether the client pays the store directly (no card) so the button can say so.
    const packages = rawPackages.map((p: any) => ({ ...p, paysLater: (p.paymentMode ?? ((service as any).paymentMode === 'pay_later' ? 'pay_later' : 'online')) === 'pay_later' }));
    const providers = this.engine ? await this.engine.publicProviders(service) : [];
    const store = await this.storeModel.findById(storeId).select('timezone country').lean();
    return { success: true, data: { ...service, packages, providers, timeZone: resolveStoreTimeZone(store as any) } };
  }

  /** Free times for the OWNER (walk-in / phone bookings): no "book N hours ahead" or "at most N days ahead" limits, past times still refused. */
  async getSellerSlots(sellerId: string, storeId: string, serviceId: string, dateStr: string, providerId?: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const service = await this.verifyServiceInStore(storeId, serviceId);
    const d = new Date(dateStr);
    if (!dateStr || isNaN(d.getTime())) throw new BadRequestException('date query parameter is required (YYYY-MM-DD)');
    if (!this.engine) return { success: true, data: [] };
    return { success: true, data: await this.engine.slots(service.toObject ? service.toObject() : service, d, { providerId: providerId || null, skipNotice: true }) };
  }

  async getSlots(storeId: string, serviceId: string, dateStr: string, providerId?: string) {
    if (!dateStr) throw new BadRequestException('date query parameter is required (YYYY-MM-DD)');

    const service = await this.serviceModel.findOne({ _id: serviceId, storeId, status: 'active', isDelete: false }).lean();
    if (!service) throw new NotFoundException('Service not found');
    if (this.engine) {
      const d = new Date(dateStr);
      if (isNaN(d.getTime())) throw new BadRequestException('Invalid date');
      return { success: true, data: await this.engine.slots(service, d, { providerId: providerId || null }) };
    }

    const date = new Date(dateStr);
    if (isNaN(date.getTime())) throw new BadRequestException('Invalid date');

    const availability = await this.availabilityModel.findOne({ serviceId }).lean();

    const dayStart = new Date(date); dayStart.setUTCHours(0, 0, 0, 0);
    const dayEnd = new Date(date); dayEnd.setUTCHours(23, 59, 59, 999);
    const existingBookings = await this.bookingModel
      .find({ serviceId, date: { $gte: dayStart, $lte: dayEnd }, status: { $in: ['pending_payment', 'confirmed'] } })
      .select('startTime')
      .lean();

    const slots = computeAvailableSlots(
      availability as any,
      (service as any).durationMinutes,
      (service as any).capacityPerSlot,
      date,
      existingBookings as any,
    );

    return { success: true, data: slots };
  }
}
