/* eslint-disable prettier/prettier */
import { AuditStoreWrites } from '@/activity-log/audit-store-writes';
import {
  Controller, Get, Post, Patch, Delete, Put,
  Param, Body, Query, Req, Res, UseGuards, UseInterceptors, UploadedFile, Header, NotFoundException, ForbiddenException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor';
import { BookableServicesService } from './bookable-services.service';
import { BookingsService } from './bookings.service';
import { CreateServiceDto } from './dto/create-service.dto';
import { BookingRunsService } from './booking-runs.service';
import { BookingDeparturesService, type DepartureInput } from './booking-departures.service';
import { UpdateServiceDto } from './dto/update-service.dto';
import { UpdateAvailabilityDto } from './dto/update-availability.dto';
import { CreatePackageDto } from './dto/create-package.dto';
import { UpdatePackageDto } from './dto/update-package.dto';
import { BookAppointmentDto } from './dto/book-appointment.dto';
import { PurchasePackageDto } from './dto/purchase-package.dto';
import { RescheduleBookingDto } from './dto/reschedule-booking.dto';
import { CancelBookingDto } from './dto/cancel-booking.dto';
import { resolveBuyerStoreScope } from '../common/store-scope.util';
import { BookingProvidersService } from './booking-providers.service';
import { BookingAgentsService } from './booking-agents.service';
import { canSeeSensitive } from './utils/sensitive-data.util';
import { BookingSharesService } from './booking-shares.service';
import { BookingCouponsService } from './booking-coupons.service';
import { BookingJobsService } from './booking-jobs.service';
import { BookingQuotesService } from './booking-quotes.service';
import { BookingRentalsService } from './booking-rentals.service';
import { CouponInputDto } from './dto/coupon.dto';
import { AgentInputDto } from './dto/agent.dto';
import { BookingResourcesService } from './booking-resources.service';
import { BookingGoogleCalendarService } from './booking-google-calendar.service';
import { sellerAppUrl } from '../common/app-urls.util';
import { verifyCalendarState } from './utils/google-calendar-state.util';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { privateUploadFileFilter } from '../upload/upload-file-validation';
import { INTAKE_MAX_BYTES } from './utils/intake-file.util';
import { ProviderInputDto } from './dto/provider.dto';
import { SellerCreateBookingDto } from './dto/seller-create-booking.dto';
import { BookingClientsService } from './booking-clients.service';
import { BookingWaitlistService } from './booking-waitlist.service';
import { BookingReportsService } from './booking-reports.service';
import { BookingSettingsService } from './booking-settings.service';
import { BookingStartersService } from './booking-starters.service';
import { BookingReviewsService } from './booking-reviews.service';
import { BookingPaymentsService } from './booking-payments.service';
import { PROOF_MAX_BYTES } from '../common/payment-proof-file.util';

@ApiTags('Bookings')
@AuditStoreWrites('booking', 'products')
@Controller('api/bookings')
export class BookingsController {
  constructor(
    private readonly servicesService: BookableServicesService,
    private readonly bookingsService: BookingsService,
    private readonly providersService: BookingProvidersService,
    private readonly agentsService: BookingAgentsService,
    private readonly sharesService: BookingSharesService,
    private readonly couponsService: BookingCouponsService,
    private readonly jobsService: BookingJobsService,
    private readonly quotesService: BookingQuotesService,
    private readonly rentalsService: BookingRentalsService,
    private readonly clientsService: BookingClientsService,
    private readonly waitlistService: BookingWaitlistService,
    private readonly reportsService: BookingReportsService,
    private readonly settingsService: BookingSettingsService,
    private readonly startersService: BookingStartersService,
    private readonly reviewsService: BookingReviewsService,
    private readonly resourcesService: BookingResourcesService,
    private readonly calendarService: BookingGoogleCalendarService,
    private readonly departuresService: BookingDeparturesService,
    private readonly paymentsService: BookingPaymentsService,
    private readonly runsService: BookingRunsService,
  ) {}

  /** The provider a staff login is limited to (null = owner, or staff who is not linked to one person's calendar). */
  private async ownProvider(req: any, storeId: string): Promise<string | null> {
    if (req.user?.role !== 'staff') return null;
    return this.providersService.providerIdForStaff(storeId, String(req.user.userId));
  }
  /** Owner-level areas (clients, reports, team, settings) are closed to a staff login limited to one person's calendar. */
  private async ownerArea(req: any, storeId: string): Promise<void> {
    if (req.user?.role === 'seller') await this.settingsService.assertOwner(String(req.user.userId), storeId);
    if (await this.ownProvider(req, storeId)) throw new ForbiddenException('This area is only for the store owner and unrestricted staff.');
  }
  private async ownBooking(req: any, storeId: string, id: string): Promise<void> {
    const p = await this.ownProvider(req, storeId);
    if (p) await this.bookingsService.assertProviderOwns(storeId, id, p);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // BUYER — static routes registered first (same "static before parameterized"
  // convention used by SubscriptionsController/Orders/POS).
  // ═══════════════════════════════════════════════════════════════════════════

  @Get('public/:storeId/services')
  browseServices(@Param('storeId') storeId: string) {
    return this.servicesService.browseServices(storeId);
  }

  @Get('public/:storeId/services/:serviceId')
  getServiceDetail(@Param('storeId') storeId: string, @Param('serviceId') serviceId: string) {
    return this.servicesService.getServiceDetail(storeId, serviceId);
  }

  @Get('public/:storeId/services/:serviceId/departures')
  publicDepartures(@Param('storeId') storeId: string, @Param('serviceId') serviceId: string) {
    return this.departuresService.listPublic(storeId, serviceId);
  }

  /** The exact price of a choice (people, options, add-ons, date, time), so the page shows what the booking will really cost. */
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Post('public/:storeId/services/:serviceId/quote')
  quote(@Param('storeId') storeId: string, @Param('serviceId') serviceId: string, @Body() body: any) {
    return this.bookingsService.quote(storeId, serviceId, {
      date: typeof body?.date === 'string' ? body.date : undefined, startTime: typeof body?.startTime === 'string' ? body.startTime : undefined,
      options: body?.options, partySize: Number(body?.partySize) || 1, addonIds: Array.isArray(body?.addonIds) ? body.addonIds.map(String) : undefined,
      departureId: body?.departureId ? String(body.departureId) : undefined, rooms: body?.rooms, locationType: typeof body?.locationType === 'string' ? body.locationType : undefined, serviceAddress: body?.serviceAddress && typeof body.serviceAddress === 'object' ? { addressLine1: String(body.serviceAddress.addressLine1 ?? ''), city: String(body.serviceAddress.city ?? '') } : undefined, couponCode: typeof body?.couponCode === 'string' ? body.couponCode : undefined,
    });
  }

  @Get('public/:storeId/services/:serviceId/slots')
  getSlots(
    @Param('storeId') storeId: string,
    @Param('serviceId') serviceId: string,
    @Query('date') date: string,
    @Query('providerId') providerId?: string,
  ) {
    return this.servicesService.getSlots(storeId, serviceId, date, providerId);
  }

  // Ratings of a service (only the visible ones) and the average.
  /** Google sends the seller back here after the consent screen. Public on purpose: the signed state says who is connecting. */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('google-calendar/callback')
  async googleCalendarCallback(@Query('code') code: string, @Query('state') state: string, @Query('error') error: string, @Res() res: any) {
    const out = error ? { storeId: this.calendarStoreOf(state), ok: false, reason: 'denied' } : await this.calendarService.handleCallback(String(code ?? ''), String(state ?? ''));
    const target = out.storeId ? `${sellerAppUrl()}/store/${encodeURIComponent(out.storeId)}/appointments?google=${out.ok ? 'connected' : 'error'}${out.ok ? '' : `&reason=${encodeURIComponent((out as any).reason ?? 'failed')}`}` : `${sellerAppUrl()}/`;
    return res.redirect(302, target);
  }

  private calendarStoreOf(state: string): string | null {
    try { return verifyCalendarState(String(state ?? ''))?.storeId ?? null; } catch { return null; }
  }

  @Throttle({ default: { limit: 6, ttl: 600_000 } })
  @Post('public/:storeId/intake-upload')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: INTAKE_MAX_BYTES, files: 1 }, fileFilter: privateUploadFileFilter }))
  intakeUpload(@Param('storeId') storeId: string, @UploadedFile() file?: Express.Multer.File) {
    return this.bookingsService.uploadIntakeFile(storeId, file);
  }

  @Get('public/:storeId/services/:serviceId/reviews')
  serviceReviews(@Param('storeId') storeId: string, @Param('serviceId') serviceId: string) {
    return this.reviewsService.publicList(storeId, serviceId);
  }

  // Review of a finished appointment from the email link (no login): the signed token is the access.
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('manage/:token/review')
  async manageReviewState(@Param('token') token: string) {
    return this.reviewsService.state(await this.bookingsService.bookingForToken(token));
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('manage/:token/review')
  async manageReview(@Param('token') token: string, @Body() body: { rating?: number; comment?: string }) {
    return this.reviewsService.create(await this.bookingsService.bookingForToken(token), body);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('my/:id/review')
  async myReview(@Req() req: any, @Param('id') id: string, @Body() body: { storeId?: string; rating?: number; comment?: string }) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, body?.storeId);
    return this.reviewsService.create(await this.bookingsService.bookingForBuyer(req.user.userId, id, storeId as string), body);
  }

  // What the booking page needs: may a visitor book without an account, which details are asked, which days the whole store is closed.
  @Get('public/:storeId/settings')
  publicSettings(@Param('storeId') storeId: string) {
    return this.settingsService.publicView(storeId);
  }

  // Read-only calendar feed a seller subscribes to in Google / Apple / Outlook calendar (the signed token is the access).
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('feed/:token')
  @Header('Content-Type', 'text/calendar; charset=utf-8')
  @Header('Cache-Control', 'private, max-age=300')
  async calendarFeed(@Param('token') token: string) {
    const ics = await this.reportsService.feed(token);
    if (!ics) throw new NotFoundException('This calendar link is not valid.');
    return ics;
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('waitlist')
  joinWaitlist(@Req() req: any, @Body() body: { storeId?: string; serviceId: string; date: string; providerId?: string }) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, body.storeId);
    return this.waitlistService.join(req.user.userId, { storeId: storeId as string, serviceId: body.serviceId, date: body.date, providerId: body.providerId });
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('waitlist/my')
  myWaitlist(@Req() req: any, @Query('storeId') storeIdQuery?: string) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, storeIdQuery);
    return this.waitlistService.mine(req.user.userId, storeId as string);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Delete('waitlist/:id')
  leaveWaitlist(@Req() req: any, @Param('id') id: string) {
    return this.waitlistService.leave(req.user.userId, id);
  }

  // Manage-my-booking link from the email: no login, the signed token IS the access (see booking-manage-token.util).
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('manage/:token')
  async manageView(@Param('token') token: string) {
    await this.rentalsService.reconcileByToken(token).catch(() => undefined);
    return this.bookingsService.manageView(token);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Patch('manage/:token/cancel')
  manageCancel(@Param('token') token: string, @Body() body: CancelBookingDto) {
    return this.bookingsService.manageCancel(token, body?.reason);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Patch('manage/:token/reschedule')
  manageReschedule(@Param('token') token: string, @Body() dto: RescheduleBookingDto) {
    return this.bookingsService.manageReschedule(token, dto);
  }

  // Receipt for an advance / balance, from the e-mailed manage link (no login).
  @Throttle({ default: { limit: 6, ttl: 600_000 } })
  @Post('manage/:token/payments/:paymentId/proof')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: PROOF_MAX_BYTES, files: 1 }, fileFilter: privateUploadFileFilter }))
  manageSubmitProof(@Param('token') token: string, @Param('paymentId') paymentId: string, @Body() body: { reference?: string; senderName?: string }, @UploadedFile() file?: Express.Multer.File) {
    return this.paymentsService.submitProofByToken(token, paymentId, file, body ?? {});
  }

  // Rentals: free items per day, a price check, and the booking itself.
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('public/:storeId/services/:serviceId/rental-availability')
  rentalAvailability(@Param('storeId') storeId: string, @Param('serviceId') serviceId: string, @Query('from') from: string, @Query('to') to: string) {
    return this.rentalsService.availability(storeId, serviceId, String(from ?? ''), String(to ?? ''));
  }

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('public/:storeId/services/:serviceId/rental-quote')
  rentalQuote(@Param('storeId') storeId: string, @Param('serviceId') serviceId: string, @Query('from') from: string, @Query('to') to: string, @Query('quantity') quantity?: string) {
    return this.rentalsService.quote(storeId, serviceId, String(from ?? ''), String(to ?? ''), Number(quantity) || 1);
  }

  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Post('public/:storeId/services/:serviceId/rent')
  rent(@Param('storeId') storeId: string, @Param('serviceId') serviceId: string, @Body() body: any) {
    return this.rentalsService.book(storeId, serviceId, body);
  }

  // Price requests (quotes): a customer asks, the store answers, the customer accepts from a private link.
  @Throttle({ default: { limit: 5, ttl: 600_000 } })
  @Post('public/:storeId/quotes')
  requestQuote(@Param('storeId') storeId: string, @Body() body: any) {
    return this.quotesService.request(storeId, null, body);
  }

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('quotes/view/:token')
  viewQuote(@Param('token') token: string) {
    return this.quotesService.view(token);
  }

  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Post('quotes/view/:token/accept')
  acceptQuote(@Param('token') token: string) {
    return this.quotesService.accept(token);
  }

  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Post('quotes/view/:token/decline')
  declineQuote(@Param('token') token: string, @Body() body: { reason?: string }) {
    return this.quotesService.decline(token, String(body?.reason ?? ''));
  }

  // The job tracker for a visit: the customer follows it from the booking link and signs off at the end.
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('manage/:token/job')
  manageJob(@Param('token') token: string) {
    return this.jobsService.customerView(token);
  }

  @Throttle({ default: { limit: 5, ttl: 600_000 } })
  @Post('manage/:token/sign-off')
  manageSignOff(@Param('token') token: string, @Body() body: { name?: string }) {
    return this.jobsService.signOff(token, String(body?.name ?? ''));
  }

  // Group booking: the leader asks the other people to pay their own part, each through their own link.
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Post('manage/:token/shares')
  createShares(@Param('token') token: string, @Body() body: { shares: { name?: string; email?: string; amount?: number }[] }) {
    return this.sharesService.createByToken(token, body?.shares ?? []);
  }

  @Throttle({ default: { limit: 20, ttl: 600_000 } })
  @Delete('manage/:token/shares/:paymentId')
  voidShare(@Param('token') token: string, @Param('paymentId') paymentId: string) {
    return this.sharesService.voidByToken(token, paymentId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Post('my/:id/shares')
  myCreateShares(@Req() req: any, @Param('id') id: string, @Body() body: { storeId?: string; shares: { name?: string; email?: string; amount?: number }[] }) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, body?.storeId);
    return this.sharesService.createForBuyer(req.user.userId, id, body?.shares ?? [], storeId as string);
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('share/:shareToken')
  viewShare(@Param('shareToken') shareToken: string) {
    return this.sharesService.viewShare(shareToken);
  }

  @Throttle({ default: { limit: 6, ttl: 600_000 } })
  @Post('share/:shareToken/proof')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: PROOF_MAX_BYTES, files: 1 }, fileFilter: privateUploadFileFilter }))
  shareSubmitProof(@Param('shareToken') shareToken: string, @Body() body: { reference?: string; senderName?: string }, @UploadedFile() file?: Express.Multer.File) {
    return this.paymentsService.submitProofByShareToken(shareToken, file, body ?? {});
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 6, ttl: 600_000 } })
  @Post('my/:id/payments/:paymentId/proof')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: PROOF_MAX_BYTES, files: 1 }, fileFilter: privateUploadFileFilter }))
  mySubmitProof(@Req() req: any, @Param('id') id: string, @Param('paymentId') paymentId: string, @Body() body: { storeId?: string; reference?: string; senderName?: string }, @UploadedFile() file?: Express.Multer.File) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, body?.storeId);
    return this.paymentsService.submitProofForBuyer(req.user.userId, id, paymentId, file, body ?? {}, storeId as string);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(IdempotencyInterceptor)
  // Same tighter-than-default ceiling as Subscriptions' POST subscribe — this
  // endpoint moves money and creates provider-side charge objects.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('book')
  book(@Req() req: any, @Body() dto: BookAppointmentDto) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, (dto as any).storeId);
    return this.bookingsService.book(req.user.userId, dto, req.headers['idempotency-key'], storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(IdempotencyInterceptor)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('packages/:packageId/purchase')
  purchasePackage(@Req() req: any, @Param('packageId') packageId: string, @Body() _dto: PurchasePackageDto) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, (_dto as any)?.storeId);
    return this.bookingsService.purchasePackage(req.user.userId, packageId, req.headers['idempotency-key'], storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('my')
  listMyBookings(@Req() req: any, @Query() query: any) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, query.storeId);
    return this.bookingsService.listMyBookings(req.user.userId, query, storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('my/packages')
  listMyPackages(@Req() req: any, @Query('storeId') storeIdQuery: string) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, storeIdQuery);
    return this.bookingsService.listMyPackages(req.user.userId, storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('my/:id')
  getMyBookingById(@Req() req: any, @Param('id') id: string, @Query('storeId') storeIdQuery: string) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, storeIdQuery);
    return this.bookingsService.getMyBookingById(req.user.userId, id, storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch('my/:id/cancel')
  cancelMyBooking(@Req() req: any, @Param('id') id: string, @Body() body: CancelBookingDto) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, (body as any)?.storeId);
    return this.bookingsService.cancelMyBooking(req.user.userId, id, body.reason, storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch('my/:id/reschedule')
  rescheduleMyBooking(@Req() req: any, @Param('id') id: string, @Body() dto: RescheduleBookingDto) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, (dto as any)?.storeId);
    return this.bookingsService.rescheduleMyBooking(req.user.userId, id, dto, storeId);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SELLER — store-scoped (parameterized routes registered last)
  // ═══════════════════════════════════════════════════════════════════════════

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Post(':storeId/services')
  async createService(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: CreateServiceDto) {
    await this.ownerArea(req, storeId);
    return this.servicesService.createService(actingSellerId(req.user), storeId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/services')
  listServices(@Req() req: any, @Param('storeId') storeId: string) {
    return this.servicesService.listServices(actingSellerId(req.user), storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/services/:serviceId')
  async getService(@Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string) {
    await this.ownerArea(req, storeId);
    return this.servicesService.getService(actingSellerId(req.user), storeId, serviceId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/services/:serviceId')
  async updateService(
    @Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string, @Body() dto: UpdateServiceDto,
  ) {
    await this.ownerArea(req, storeId);
    return this.servicesService.updateService(actingSellerId(req.user), storeId, serviceId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Get(':storeId/services/:serviceId/departures')
  async listDepartures(@Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string) {
    return this.departuresService.listForSeller(actingSellerId(req.user), storeId, serviceId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Get(':storeId/services/:serviceId/departures/:departureId/manifest')
  async departureManifest(@Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string, @Param('departureId') departureId: string) {
    await this.ownerArea(req, storeId);
    return this.departuresService.manifest(actingSellerId(req.user), storeId, serviceId, departureId, canSeeSensitive(req.user));
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Post(':storeId/services/:serviceId/departures/:departureId/decide')
  async decideDeparture(@Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string, @Param('departureId') departureId: string, @Body() body: { action?: string }) {
    await this.ownerArea(req, storeId);
    return this.runsService.decideNow(actingSellerId(req.user), storeId, serviceId, departureId, String(body?.action ?? ''));
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Post(':storeId/services/:serviceId/departures')
  async createDeparture(@Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string, @Body() body: DepartureInput) {
    await this.ownerArea(req, storeId);
    return this.departuresService.create(actingSellerId(req.user), storeId, serviceId, body ?? {});
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/services/:serviceId/departures/:departureId')
  async updateDeparture(@Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string, @Param('departureId') departureId: string, @Body() body: DepartureInput) {
    await this.ownerArea(req, storeId);
    return this.departuresService.update(actingSellerId(req.user), storeId, serviceId, departureId, body ?? {});
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Delete(':storeId/services/:serviceId/departures/:departureId')
  async deleteDeparture(@Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string, @Param('departureId') departureId: string) {
    await this.ownerArea(req, storeId);
    return this.departuresService.remove(actingSellerId(req.user), storeId, serviceId, departureId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Delete(':storeId/services/:serviceId')
  async archiveService(@Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string) {
    await this.ownerArea(req, storeId);
    return this.servicesService.archiveService(actingSellerId(req.user), storeId, serviceId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/services/:serviceId/slots')
  sellerSlots(@Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string, @Query('date') date: string, @Query('providerId') providerId?: string) {
    return this.servicesService.getSellerSlots(actingSellerId(req.user), storeId, serviceId, date, providerId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/services/:serviceId/availability')
  async getAvailability(@Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string) {
    await this.ownerArea(req, storeId);
    return this.servicesService.getAvailability(actingSellerId(req.user), storeId, serviceId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Put(':storeId/services/:serviceId/availability')
  async setAvailability(
    @Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string, @Body() dto: UpdateAvailabilityDto,
  ) {
    await this.ownerArea(req, storeId);
    return this.servicesService.setAvailability(actingSellerId(req.user), storeId, serviceId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/services/:serviceId/packages')
  async listPackages(@Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string) {
    await this.ownerArea(req, storeId);
    return this.servicesService.listPackages(actingSellerId(req.user), storeId, serviceId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Post(':storeId/services/:serviceId/packages')
  async createPackage(
    @Req() req: any, @Param('storeId') storeId: string, @Param('serviceId') serviceId: string, @Body() dto: CreatePackageDto,
  ) {
    await this.ownerArea(req, storeId);
    return this.servicesService.createPackage(actingSellerId(req.user), storeId, serviceId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/services/:serviceId/packages/:packageId')
  async updatePackage(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @Param('serviceId') serviceId: string,
    @Param('packageId') packageId: string,
    @Body() dto: UpdatePackageDto,
  ) {
    await this.ownerArea(req, storeId);
    return this.servicesService.updatePackage(actingSellerId(req.user), storeId, serviceId, packageId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Delete(':storeId/services/:serviceId/packages/:packageId')
  async archivePackage(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @Param('serviceId') serviceId: string,
    @Param('packageId') packageId: string,
  ) {
    await this.ownerArea(req, storeId);
    return this.servicesService.archivePackage(actingSellerId(req.user), storeId, serviceId, packageId);
  }

  // ── Bookings — "dashboard" is a static suffix and must be registered
  // before the ":id" parameterized routes below it. ──────────────────────

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/bookings/dashboard')
  async getBookingsDashboard(@Req() req: any, @Param('storeId') storeId: string) {
    await this.ownerArea(req, storeId);
    return this.bookingsService.getSellerDashboard(actingSellerId(req.user), storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/bookings')
  async listSellerBookings(@Req() req: any, @Param('storeId') storeId: string, @Query() query: any) {
    const own = await this.ownProvider(req, storeId);
    return this.bookingsService.listSellerBookings(actingSellerId(req.user), storeId, own ? { ...query, providerId: own } : query, canSeeSensitive(req.user));
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/bookings/:id')
  async getSellerBookingById(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.ownBooking(req, storeId, id);
    return this.bookingsService.getSellerBookingById(actingSellerId(req.user), storeId, id, canSeeSensitive(req.user));
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/bookings/:id/confirm')
  async confirmBooking(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.ownBooking(req, storeId, id);
    // A booking still waiting for its advance is confirmed by recording that advance as received (totals, finance row and balance schedule follow).
    const open = await this.paymentsService.openAdvanceId(storeId, id);
    if (open) return this.paymentsService.approve(storeId, id, open, String(req.user.userId), 'seller');
    return this.bookingsService.confirmBooking(actingSellerId(req.user), storeId, id);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/bookings/:id/complete')
  async completeBooking(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body?: { tipAmount?: number }) {
    await this.ownBooking(req, storeId, id);
    return this.bookingsService.completeBooking(actingSellerId(req.user), storeId, id, body?.tipAmount);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/bookings/:id/tip')
  async setTip(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: { tipAmount?: number }) {
    await this.ownBooking(req, storeId, id);
    return this.bookingsService.setTip(actingSellerId(req.user), storeId, id, body?.tipAmount);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/bookings/:id/cancel')
  async sellerCancelBooking(
    @Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: CancelBookingDto,
  ) {
    await this.ownBooking(req, storeId, id);
    return this.bookingsService.sellerCancelBooking(actingSellerId(req.user), storeId, id, body.reason);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/bookings/:id/reschedule')
  async sellerRescheduleBooking(
    @Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() dto: RescheduleBookingDto,
  ) {
    await this.ownBooking(req, storeId, id);
    return this.bookingsService.sellerRescheduleBooking(actingSellerId(req.user), storeId, id, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Post(':storeId/bookings')
  async sellerCreateBooking(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: SellerCreateBookingDto) {
    const own = await this.ownProvider(req, storeId);
    return this.bookingsService.sellerCreateBooking(actingSellerId(req.user), storeId, own ? { ...dto, providerId: own } : dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/bookings/:id/cancel-series')
  async cancelSeries(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: CancelBookingDto) {
    await this.ownBooking(req, storeId, id);
    return this.bookingsService.cancelSeries(actingSellerId(req.user), storeId, id, body?.reason);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/clients')
  async listClients(@Req() req: any, @Param('storeId') storeId: string, @Query() query: any) {
    await this.ownerArea(req, storeId);
    return this.clientsService.list(actingSellerId(req.user), storeId, query);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/clients/:clientKey')
  async clientDetail(@Req() req: any, @Param('storeId') storeId: string, @Param('clientKey') clientKey: string) {
    await this.ownerArea(req, storeId);
    return this.clientsService.detail(actingSellerId(req.user), storeId, clientKey);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Put(':storeId/clients/:clientKey/note')
  async saveClientNote(@Req() req: any, @Param('storeId') storeId: string, @Param('clientKey') clientKey: string, @Body() body: { note?: string }) {
    await this.ownerArea(req, storeId);
    return this.clientsService.saveNote(actingSellerId(req.user), storeId, clientKey, body?.note ?? '');
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/waitlist')
  async sellerWaitlist(@Req() req: any, @Param('storeId') storeId: string) {
    await this.ownerArea(req, storeId);
    return this.waitlistService.listForSeller(actingSellerId(req.user), storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/reports')
  async report(@Req() req: any, @Param('storeId') storeId: string, @Query() query: { from?: string; to?: string }) {
    await this.ownerArea(req, storeId);
    return this.reportsService.report(actingSellerId(req.user), storeId, query);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/calendar-feed')
  async calendarFeedLink(@Req() req: any, @Param('storeId') storeId: string, @Query('providerId') providerId?: string) {
    await this.ownerArea(req, storeId);
    return this.reportsService.feedLink(actingSellerId(req.user), storeId, providerId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Post(':storeId/bookings/check-in')
  async checkIn(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { code?: string }) {
    const own = await this.ownProvider(req, storeId);
    return this.bookingsService.checkIn(actingSellerId(req.user), storeId, String(body?.code ?? ''), String(req.user?.userId ?? req.user?.sub ?? req.user?.id ?? ''), own);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/bookings/:id/undo-check-in')
  async undoCheckIn(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.ownBooking(req, storeId, id);
    return this.bookingsService.undoCheckIn(actingSellerId(req.user), storeId, id);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/bookings/:id/no-show')
  async markNoShow(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.ownBooking(req, storeId, id);
    return this.bookingsService.markNoShow(actingSellerId(req.user), storeId, id);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Get(':storeId/package-purchases')
  async listPackagePurchases(@Req() req: any, @Param('storeId') storeId: string, @Query('status') status?: string) {
    await this.ownerArea(req, storeId);
    return this.bookingsService.listStorePackagePurchases(actingSellerId(req.user), storeId, status);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/package-purchases/:purchaseId/paid')
  async markPackagePaid(@Req() req: any, @Param('storeId') storeId: string, @Param('purchaseId') purchaseId: string) {
    await this.ownerArea(req, storeId);
    return this.bookingsService.markPackagePaid(actingSellerId(req.user), storeId, purchaseId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/package-purchases/:purchaseId/cancel')
  async cancelPendingPackage(@Req() req: any, @Param('storeId') storeId: string, @Param('purchaseId') purchaseId: string) {
    await this.ownerArea(req, storeId);
    return this.bookingsService.cancelPendingPackage(actingSellerId(req.user), storeId, purchaseId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/bookings/:id/balance-paid')
  async markBalancePaid(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.ownBooking(req, storeId, id);
    return this.bookingsService.markBalancePaid(actingSellerId(req.user), storeId, id);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/bookings/:id/refund-returned')
  async refundReturned(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.ownBooking(req, storeId, id);
    return this.paymentsService.markRefundReturned(storeId, id, String(req.user.userId));
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Get(':storeId/bookings/:id/payments/:paymentId/proof-url')
  async paymentProofUrl(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Param('paymentId') paymentId: string) {
    await this.ownBooking(req, storeId, id);
    return this.paymentsService.proofUrl(storeId, id, paymentId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Patch(':storeId/bookings/:id/payments/:paymentId/approve')
  async approvePayment(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Param('paymentId') paymentId: string) {
    await this.ownBooking(req, storeId, id);
    return this.paymentsService.approve(storeId, id, paymentId, String(req.user.userId), 'proof');
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Patch(':storeId/bookings/:id/payments/:paymentId/mark-paid')
  async markPaymentPaid(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Param('paymentId') paymentId: string) {
    await this.ownBooking(req, storeId, id);
    return this.paymentsService.approve(storeId, id, paymentId, String(req.user.userId), 'seller');
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Patch(':storeId/bookings/:id/payments/:paymentId/reject')
  async rejectPayment(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Param('paymentId') paymentId: string, @Body() body: { reason?: string }) {
    await this.ownBooking(req, storeId, id);
    return this.paymentsService.reject(storeId, id, paymentId, String(body?.reason ?? ''), String(req.user.userId));
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/bookings/:id/intake-file')
  async intakeFile(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Query('fileId') fileId: string) {
    await this.ownBooking(req, storeId, id);
    return this.bookingsService.intakeFileUrl(actingSellerId(req.user), storeId, id, String(fileId ?? ''));
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/google-calendar')
  async googleCalendarStatus(@Req() req: any, @Param('storeId') storeId: string) {
    await this.ownerArea(req, storeId);
    return { success: true, data: await this.calendarService.status(actingSellerId(req.user), storeId) };
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Post(':storeId/google-calendar/connect')
  async googleCalendarConnect(@Req() req: any, @Param('storeId') storeId: string) {
    await this.ownerArea(req, storeId);
    return { success: true, data: await this.calendarService.authUrl(actingSellerId(req.user), storeId) };
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/google-calendar')
  async googleCalendarSettings(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { blockBusy?: boolean; createMeet?: boolean }) {
    await this.ownerArea(req, storeId);
    return { success: true, data: await this.calendarService.updateSettings(actingSellerId(req.user), storeId, body ?? {}) };
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Delete(':storeId/google-calendar')
  async googleCalendarDisconnect(@Req() req: any, @Param('storeId') storeId: string) {
    await this.ownerArea(req, storeId);
    return this.calendarService.disconnect(actingSellerId(req.user), storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/resources')
  listResources(@Req() req: any, @Param('storeId') storeId: string) {
    return this.resourcesService.list(actingSellerId(req.user), storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Post(':storeId/resources')
  async createResource(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { name?: string }) {
    await this.ownerArea(req, storeId);
    return this.resourcesService.create(actingSellerId(req.user), storeId, body);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/resources/:resourceId')
  async updateResource(@Req() req: any, @Param('storeId') storeId: string, @Param('resourceId') resourceId: string, @Body() body: { name?: string; status?: string }) {
    await this.ownerArea(req, storeId);
    return this.resourcesService.update(actingSellerId(req.user), storeId, resourceId, body);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Delete(':storeId/resources/:resourceId')
  async removeResource(@Req() req: any, @Param('storeId') storeId: string, @Param('resourceId') resourceId: string) {
    await this.ownerArea(req, storeId);
    return this.resourcesService.remove(actingSellerId(req.user), storeId, resourceId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/bookings/:id/job')
  async jobView(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.ownBooking(req, storeId, id);
    await this.jobsService.assertOwner(actingSellerId(req.user), storeId);
    return this.jobsService.sellerView(storeId, id);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/bookings/:id/job-status')
  async jobStatus(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: { status?: string }) {
    await this.ownBooking(req, storeId, id);
    await this.jobsService.assertOwner(actingSellerId(req.user), storeId);
    return this.jobsService.setStatus(storeId, id, String(body?.status ?? ''), String(req.user.userId));
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post(':storeId/bookings/:id/job-photos')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: PROOF_MAX_BYTES, files: 1 }, fileFilter: privateUploadFileFilter }))
  async jobPhoto(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: { kind?: string }, @UploadedFile() file?: Express.Multer.File) {
    await this.ownBooking(req, storeId, id);
    await this.jobsService.assertOwner(actingSellerId(req.user), storeId);
    return this.jobsService.addPhoto(storeId, id, file, String(body?.kind ?? 'other'), String(req.user.userId));
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Delete(':storeId/bookings/:id/job-photos/:photoId')
  async jobPhotoRemove(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Param('photoId') photoId: string) {
    await this.ownBooking(req, storeId, id);
    await this.jobsService.assertOwner(actingSellerId(req.user), storeId);
    return this.jobsService.removePhoto(storeId, id, photoId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/quotes')
  async listQuotes(@Req() req: any, @Param('storeId') storeId: string, @Query('status') status?: string) {
    await this.ownerArea(req, storeId);
    return this.quotesService.list(actingSellerId(req.user), storeId, status);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post(':storeId/quotes/:id/send')
  async sendQuote(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: any) {
    await this.ownerArea(req, storeId);
    return this.quotesService.send(actingSellerId(req.user), storeId, id, body);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/quotes/:id/lines/:lineId')
  async markQuoteLine(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Param('lineId') lineId: string, @Body() body: { paid?: boolean }) {
    await this.ownerArea(req, storeId);
    return this.quotesService.markLine(actingSellerId(req.user), storeId, id, lineId, body?.paid === true);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/bookings/:id/deposit')
  async rentalDeposit(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: { status?: string }) {
    await this.ownBooking(req, storeId, id);
    return this.rentalsService.setDeposit(actingSellerId(req.user), storeId, id, String(body?.status ?? ''));
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/quotes/:id/close')
  async closeQuote(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.ownerArea(req, storeId);
    return this.quotesService.close(actingSellerId(req.user), storeId, id);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Post(':storeId/quotes/:id/create-booking')
  async createQuoteBooking(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: { date?: string; startTime?: string }) {
    await this.ownerArea(req, storeId);
    const sellerId = actingSellerId(req.user);
    const q: any = await this.quotesService.acceptedForBooking(sellerId, storeId, id);
    const created: any = await this.bookingsService.sellerCreateBooking(sellerId, storeId, {
      serviceId: q.serviceId, date: String(body?.date ?? ''), startTime: String(body?.startTime ?? ''),
      customerName: q.customerName, customerEmail: q.customerEmail || undefined, customerPhone: q.customerPhone || undefined,
      note: ('Quote: ' + (q.details || '')).slice(0, 500),
    } as any);
    const bookingId = String(created?.data?._id ?? created?.data?.id ?? '');
    if (bookingId) await this.quotesService.attachCreatedBooking(storeId, id, bookingId);
    return created;
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/quotes/:id/booking')
  async linkQuoteBooking(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: { bookingId?: string }) {
    await this.ownerArea(req, storeId);
    return this.quotesService.linkBooking(actingSellerId(req.user), storeId, id, String(body?.bookingId ?? ''));
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/coupons')
  listCoupons(@Req() req: any, @Param('storeId') storeId: string) {
    return this.couponsService.list(actingSellerId(req.user), storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Post(':storeId/coupons')
  async createCoupon(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: CouponInputDto) {
    await this.ownerArea(req, storeId);
    return this.couponsService.create(actingSellerId(req.user), storeId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/coupons/:couponId')
  async updateCoupon(@Req() req: any, @Param('storeId') storeId: string, @Param('couponId') couponId: string, @Body() dto: CouponInputDto) {
    await this.ownerArea(req, storeId);
    return this.couponsService.update(actingSellerId(req.user), storeId, couponId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Delete(':storeId/coupons/:couponId')
  async removeCoupon(@Req() req: any, @Param('storeId') storeId: string, @Param('couponId') couponId: string) {
    await this.ownerArea(req, storeId);
    return this.couponsService.remove(actingSellerId(req.user), storeId, couponId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/agents')
  listAgents(@Req() req: any, @Param('storeId') storeId: string) {
    return this.agentsService.list(actingSellerId(req.user), storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Get(':storeId/agents-report')
  agentsReport(@Req() req: any, @Param('storeId') storeId: string, @Query() query: { from?: string; to?: string }) {
    return this.agentsService.report(actingSellerId(req.user), storeId, query);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Post(':storeId/agents')
  async createAgent(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: AgentInputDto) {
    await this.ownerArea(req, storeId);
    return this.agentsService.create(actingSellerId(req.user), storeId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/agents/:agentId')
  async updateAgent(@Req() req: any, @Param('storeId') storeId: string, @Param('agentId') agentId: string, @Body() dto: AgentInputDto) {
    await this.ownerArea(req, storeId);
    return this.agentsService.update(actingSellerId(req.user), storeId, agentId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/agents/:agentId/mark-paid')
  async markAgentPaid(@Req() req: any, @Param('storeId') storeId: string, @Param('agentId') agentId: string, @Body() body: { to?: string }) {
    await this.ownerArea(req, storeId);
    return this.agentsService.markPaid(actingSellerId(req.user), storeId, agentId, body ?? {});
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Delete(':storeId/agents/:agentId')
  async removeAgent(@Req() req: any, @Param('storeId') storeId: string, @Param('agentId') agentId: string) {
    await this.ownerArea(req, storeId);
    return this.agentsService.remove(actingSellerId(req.user), storeId, agentId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/providers')
  listProviders(@Req() req: any, @Param('storeId') storeId: string) {
    return this.providersService.list(actingSellerId(req.user), storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Post(':storeId/providers')
  async createProvider(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: ProviderInputDto) {
    await this.ownerArea(req, storeId);
    return this.providersService.create(actingSellerId(req.user), storeId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/providers/:providerId')
  async updateProvider(@Req() req: any, @Param('storeId') storeId: string, @Param('providerId') providerId: string, @Body() dto: ProviderInputDto) {
    await this.ownerArea(req, storeId);
    return this.providersService.update(actingSellerId(req.user), storeId, providerId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Delete(':storeId/providers/:providerId')
  async removeProvider(@Req() req: any, @Param('storeId') storeId: string, @Param('providerId') providerId: string) {
    await this.ownerArea(req, storeId);
    return this.providersService.remove(actingSellerId(req.user), storeId, providerId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/reviews/:id')
  async hideReview(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: { hidden?: boolean }) {
    await this.ownerArea(req, storeId);
    return this.reviewsService.setHidden(actingSellerId(req.user), storeId, id, body?.hidden);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/reviews')
  async listReviews(@Req() req: any, @Param('storeId') storeId: string, @Query('page') page?: string) {
    await this.ownerArea(req, storeId);
    return { success: true, data: await this.reviewsService.sellerList(actingSellerId(req.user), storeId, Number(page) || 1) };
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Put(':storeId/settings')
  async updateSettings(@Req() req: any, @Param('storeId') storeId: string, @Body() body: any) {
    await this.ownerArea(req, storeId);
    return this.settingsService.update(actingSellerId(req.user), storeId, body);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/settings')
  async getSettings(@Req() req: any, @Param('storeId') storeId: string) {
    await this.ownerArea(req, storeId);
    return { success: true, data: await this.settingsService.get(storeId) };
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.view')
  @Get(':storeId/starters')
  async listStarters(@Req() req: any, @Param('storeId') storeId: string) {
    await this.ownerArea(req, storeId);
    return { success: true, data: this.startersService.list() };
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Post(':storeId/starters/:key')
  async applyStarter(@Req() req: any, @Param('storeId') storeId: string, @Param('key') key: string) {
    await this.ownerArea(req, storeId);
    return this.startersService.apply(actingSellerId(req.user), storeId, key);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('bookings.manage')
  @Patch(':storeId/bookings/:id/meeting-link')
  async setMeetingLink(
    @Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: { meetingLink: string },
  ) {
    await this.ownBooking(req, storeId, id);
    return this.bookingsService.setMeetingLink(actingSellerId(req.user), storeId, id, body.meetingLink);
  }
}
