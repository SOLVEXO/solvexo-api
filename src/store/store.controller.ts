/* eslint-disable prettier/prettier */
import { AuditStoreWrites } from '@/activity-log/audit-store-writes';
import { Controller, Post, Get, Patch, Put, Delete, Body, Req, Res, Param, Query, UseGuards, UseInterceptors, UploadedFile, ForbiddenException } from '@nestjs/common';
import { PublicCache, PublicCacheInterceptor } from '@/storefront/public-cache.interceptor';
import { PUBLIC_BROWSE_LIMIT } from '@/storefront/public-throttle';
import { resolveCountryFromIp } from '@/common/geo-locate.util';

const visitorCountry = (req: any) => resolveCountryFromIp(req.ip) ?? 'xx';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { buildTemplatePayload, readUploadedCsv } from '../common/bulk-import/bulk-import.util';
import { CUSTOMER_IMPORT_COLUMNS } from './customer-bulk-import';
import { Throttle, SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { StoreService } from './store.service';
import { StoreThemeService } from '../store-theme/store-theme.service';
import { StorePagesService } from '../store-pages/store-pages.service';
import { UpdateStoreCustomerDto } from './dto/update-store-customer.dto';
import { BulkTagCustomersDto } from './dto/bulk-tag-customers.dto';
import { BulkArchiveCustomersDto } from './dto/bulk-archive-customers.dto';
import { BulkCustomerMarketingDto } from './dto/bulk-customer-marketing.dto';
import { MergeCustomersDto } from './dto/merge-customers.dto';
import { UpdateVerificationDto, AttachVerificationDocumentDto, SubmitVerificationDto, RequestVerificationChangeDto } from './dto/update-verification.dto';
import { resolveBuyerStoreScope } from '../common/store-scope.util';

@Controller('api/store')
export class StoreController {
  constructor(
    private readonly storeService: StoreService,
    private readonly storeThemeService: StoreThemeService,
    private readonly storePagesService: StorePagesService,
  ) {}

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Post('create-store')
  async createStore(@Req() req: any, @Body() body: any) {
    const { userId } = req.user;
    return this.storeService.createStore(userId, body);
  }

  // Store-independent requirements preview — used by onboarding BEFORE a
  // store exists (the store isn't created until the final submit step, so
  // there's no storeId yet to scope the existing `:storeId/verification/
  // requirements` route to). Pure function of country+businessType, no
  // ownership check needed. Declared as a literal segment ahead of the
  // `:storeId/...` block below so `:storeId` never swallows "verification"
  // as if it were a store id.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('verification/requirements-preview')
  async previewVerificationRequirementsStandalone(@Query() query: { country?: string; businessType?: string }) {
    return this.storeService.previewVerificationRequirementsStandalone(query);
  }

  // Same "before a store exists" precedent as the route above — used by
  // Onboarding's currency step to pre-fill (never force) a suggested
  // currency from the seller's IP-detected country.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('suggest-location')
  async suggestLocation(@Req() req: any) {
    return this.storeService.getSuggestedLocation(req.ip);
  }

  // Seller-type defaults ("What you sell" pre-selection) + the honest capability list — used by Onboarding before a store exists.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('seller-profiles')
  async getSellerProfiles() {
    return this.storeService.getSellerProfiles();
  }

  // Dashboard guidance for one store (owner or staff acting for the owner). Staff need the dashboard permission and are
  // pinned to their own store by PermissionsGuard.
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('home.view')
  @Get(':storeId/personalization')
  async getSellerPersonalization(@Req() req: any, @Param('storeId') storeId: string) {
    return this.storeService.getSellerPersonalization(actingSellerId(req.user), storeId);
  }

  // "Get traffic" steps for the Setup Guide. Same access as the rest of the dashboard guidance.
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('home.view')
  @Get(':storeId/traffic-setup')
  async getTrafficSetup(@Req() req: any, @Param('storeId') storeId: string) {
    return this.storeService.getTrafficSetup(actingSellerId(req.user), storeId);
  }

  // seller ke saare stores
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('my-stores')
  async getMyStores(@Req() req: any) {
    const { userId } = req.user;
    return this.storeService.getMyStores(userId);
  }

  // Deliberately left without a mandatory auth guard — POS pin-login and other
  // shared-device flows fetch a store before any seller session exists.
  // `OptionalJwtAuthGuard` lets an authenticated *owning* seller additionally
  // receive their own contact/stat fields (see StoreService.getStoreById)
  // without exposing that PII to anonymous/other callers.
  @UseGuards(OptionalJwtAuthGuard)
  @Get('getStoreById/:storeId')
  async getStoreById(@Req() req: any, @Param('storeId') storeId: string) {
    const u = req.user;
    const privileged = !!u && (u.role === 'admin' || (u.role === 'staff' && u.storeId === storeId));
    return this.storeService.getStoreById(storeId, u?.userId ?? null, privileged);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('settings.general.manage')
  @Patch(':storeId/privacy')
  async updateStorePrivacy(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { privacyMode: 'public' | 'password' | 'coming_soon'; password?: string; passwordMessage?: string }) {
    return this.storeService.updateStorePrivacy(actingSellerId(req.user), storeId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('settings.general.manage')
  @Patch(':storeId/sidebar-theme')
  async updateSidebarTheme(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { preset: string; bg?: string; accent?: string }) {
    return this.storeService.updateSidebarTheme(actingSellerId(req.user), storeId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('seo.manage')
  @Patch(':storeId/robots-txt')
  async updateStoreRobotsTxt(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { robotsTxtOverride: string | null }) {
    return this.storeService.updateStoreRobotsTxt(actingSellerId(req.user), storeId, body?.robotsTxtOverride ?? null);
  }

  // Solvexo POS is a single, already-published, PAID Google Play listing —
  // Google Play collects payment directly from the merchant on install, so
  // there is nothing to sell or gate on our side. This just hands back the
  // listing URL (Android only for now) so the dashboard can render a QR/link
  // to it. No Stripe, no per-store state — store-independent, so it's a
  // literal segment rather than nested under `:storeId/...`.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('pos-app-info')
  getPosAppInfo() {
    return this.storeService.getPosAppInfo();
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('onlinestore.content.manage')
  @Patch(':storeId/pinned-products')
  async updatePinnedProducts(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { productIds: string[] }) {
    return this.storeService.updatePinnedProducts(actingSellerId(req.user), storeId, Array.isArray(body?.productIds) ? body.productIds : []);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('onlinestore.content.manage')
  @Patch(':storeId/announcement')
  async updateAnnouncementBar(@Req() req: any, @Param('storeId') storeId: string, @Body() body: any) {
    return this.storeService.updateAnnouncementBar(actingSellerId(req.user), storeId, body);
  }

  // Announcement bar draft: edit without touching the live storefront, then publish together with the theme.
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('onlinestore.content.manage')
  @Get(':storeId/announcement/draft')
  async getAnnouncementDraft(@Req() req: any, @Param('storeId') storeId: string) {
    return this.storeService.getAnnouncementDraft(actingSellerId(req.user), storeId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('onlinestore.content.manage')
  @Put(':storeId/announcement/draft')
  async saveAnnouncementDraft(@Req() req: any, @Param('storeId') storeId: string, @Body() body: any) {
    return this.storeService.saveAnnouncementDraft(actingSellerId(req.user), storeId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('onlinestore.content.manage')
  @Post(':storeId/announcement/publish')
  async publishAnnouncementDraft(@Req() req: any, @Param('storeId') storeId: string) {
    return this.storeService.publishAnnouncementDraft(actingSellerId(req.user), storeId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('onlinestore.content.manage')
  @Delete(':storeId/announcement/draft')
  async discardAnnouncementDraft(@Req() req: any, @Param('storeId') storeId: string) {
    return this.storeService.discardAnnouncementDraft(actingSellerId(req.user), storeId);
  }

  // ── Seller business verification (Leads review) ────────────────────────
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get(':storeId/verification')
  async getVerification(@Req() req: any, @Param('storeId') storeId: string) {
    return this.storeService.getVerification(req.user.userId, storeId);
  }

  // Live "what would I need" preview as the seller picks country/business
  // type, before anything is saved — see StoreService.getVerificationRequirements.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get(':storeId/verification/requirements')
  async getVerificationRequirements(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @Query() query: { country?: string; businessType?: string },
  ) {
    return this.storeService.getVerificationRequirements(req.user.userId, storeId, query);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @AuditStoreWrites('verification', 'settings')
  @Patch(':storeId/verification')
  async updateVerification(@Req() req: any, @Param('storeId') storeId: string, @Body() body: UpdateVerificationDto) {
    return this.storeService.updateVerification(req.user.userId, storeId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @AuditStoreWrites('verification_document', 'settings')
  @Post(':storeId/verification/documents')
  async attachVerificationDocument(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @Body() body: AttachVerificationDocumentDto,
  ) {
    return this.storeService.attachVerificationDocument(req.user.userId, storeId, body.type, {
      publicId: body.publicId,
      resourceType: body.resourceType,
      fileName: body.fileName,
    });
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @AuditStoreWrites('verification', 'settings')
  @Post(':storeId/verification/submit')
  async submitVerification(@Req() req: any, @Param('storeId') storeId: string, @Body() body: SubmitVerificationDto) {
    return this.storeService.submitVerification(req.user.userId, storeId, {
      accepted: body?.declarationAccepted === true, ip: req.ip, userAgent: req.headers?.['user-agent'],
    });
  }

  // A VERIFIED seller asks to change their details / files (they are locked in place); an admin approves or rejects.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Post(':storeId/verification/change')
  async requestVerificationChange(@Req() req: any, @Param('storeId') storeId: string, @Body() body: RequestVerificationChangeDto) {
    return this.storeService.requestVerificationChange(req.user.userId, storeId, body, {
      accepted: body?.declarationAccepted === true, ip: req.ip, userAgent: req.headers?.['user-agent'],
    });
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Delete(':storeId/verification/change')
  async cancelVerificationChange(@Req() req: any, @Param('storeId') storeId: string) {
    return this.storeService.cancelVerificationChange(req.user.userId, storeId);
  }

  // Real "Manage general store settings" — previously seller-only with no
  // staff path at all. NOTE: storeId travels in the body, not a route
  // param, so `PermissionsGuard`'s store-scope pin is a no-op here (same
  // disclosed shape as stripe-connect.controller.ts) — real ownership is
  // still enforced by `updateStore`'s own service-layer check.
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('settings.general.manage')
  @Post('update-store')
  async updateStore(@Req() req: any, @Body() body: any) {
    const { storeId, ...updateData } = body;
    // `taxRate` is Shopify's real, separate "Manage taxes" permission —
    // fused into this same general-settings endpoint (Store has no
    // dedicated tax route), so the split is enforced imperatively here,
    // same pattern as products' price/cost split.
    if (req.user.role === 'staff' && (updateData.taxRate !== undefined || updateData.taxShipping !== undefined || updateData.taxPricesIncludeTax !== undefined || updateData.digitalEuVat !== undefined || updateData.taxOverrides !== undefined || updateData.taxRegions !== undefined || updateData.taxId !== undefined || updateData.taxRegistered !== undefined)) {
      const permissions: string[] = Array.isArray(req.user.permissions) ? req.user.permissions : [];
      if (!permissions.includes('settings.taxes.manage')) {
        throw new ForbiddenException("Your staff account doesn't have permission to manage tax settings.");
      }
    }
    // The store country decides which payment providers exist for the store — owner-only, like the payment setup.
    if (req.user.role === 'staff' && updateData.country !== undefined) {
      throw new ForbiddenException('Only the store owner can change the store country.');
    }
    return this.storeService.updateStore(actingSellerId(req.user), storeId, updateData, { id: String(req.user.userId ?? req.user.sub), role: req.user.role });
  }

  // ── Builder APIs ──────────────────────────────────────────────────────────

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('onlinestore.themes.manage')
  @AuditStoreWrites('builder_config', 'settings')
  @Post('save-builder-config')
  async saveBuilderConfig(@Req() req: any, @Body() body: any) {
    const userId = actingSellerId(req.user);
    return this.storeService.saveBuilderConfig(userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('onlinestore.themes.manage')
  @Get('builder-config/:storeId')
  async getBuilderConfig(@Req() req: any, @Param('storeId') storeId: string) {
    const userId = actingSellerId(req.user);
    return this.storeService.getBuilderConfig(userId, storeId);
  }

  // ── Public Storefront APIs ────────────────────────────────────────────────

  // Static segments ('public', 'public/top') must be declared before the
  // 'public/:slug' param route below, or they'd be swallowed by it.
  @Get('public')
  async listPublicStores(@Query() query: any) {
    return this.storeService.listPublicStores(query);
  }

  @Get('public/top')
  async getTopStores(@Query('limit') limit?: string) {
    return this.storeService.getTopStores(Math.min(20, parseInt(limit || '10') || 10));
  }

  @Get('public/platform-stats')
  async getPlatformStats() {
    return this.storeService.getPlatformStats();
  }

  // Real, dynamic Markets currency list (AdminConfigService.getEnabledCurrencies)
  // — public/no-auth since Onboarding's currency step, a buyer's currency
  // switcher, and a seller's own "Markets" card all need this before/without
  // necessarily having a seller session.
  @UseInterceptors(PublicCacheInterceptor)
  @Throttle(PUBLIC_BROWSE_LIMIT)
  @PublicCache(15)
  @Get('public/enabled-currencies')
  async getEnabledCurrencies() {
    return { success: true, data: await this.storeService.getEnabledCurrencies() };
  }

  // Registered BEFORE 'public/:slug' — same reasoning as 'resolve-domain'
  // below. Public/no-auth — a storefront visitor triggering this (on first
  // landing on a store's subdomain) is usually not logged in yet.
  @Get('public/:storeId/suggest-location')
  async suggestLocationForStore(@Req() req: any, @Param('storeId') storeId: string) {
    return this.storeService.getSuggestedLocationForStore(storeId, req.ip);
  }

// First-paint bundle: the store, its live theme and its home page in ONE round trip (the storefront used to fetch the store
  // first and only then the theme and the home page). Only a plain public store is bundled: a password-protected or coming-soon
  // store gets just the store record, and the visitor goes through the normal gated calls afterwards.
  // Registered BEFORE 'public/:slug' for the same reason as 'resolve-domain'.
  @UseInterceptors(PublicCacheInterceptor)
  @Throttle(PUBLIC_BROWSE_LIMIT)
  // 60 s (was 15): a store with few visitors was rebuilt from the database for almost every visit.
  @PublicCache(60, visitorCountry)
  @Get('public/bootstrap')
  async getStorefrontBootstrap(@Req() req: any, @Res({ passthrough: true }) res: Response, @Query('slug') slug?: string, @Query('host') host?: string) {
    const t0 = Date.now();
    const storeRes: any = slug ? await this.storeService.getPublicStore(slug, req.ip) : await this.storeService.getPublicStoreByDomain(host ?? '', req.ip);
    const store = storeRes?.data;
    if (!store?.storeId || (store.privacyMode ?? 'public') !== 'public') return { success: true, data: { store, theme: null, home: null } };
    const id = String(store.storeId);
    const t1 = Date.now();
    const [theme, home] = await Promise.all([
      this.storeThemeService.getPublic(id).then((r: any) => r?.data ?? null).catch(() => null),
      this.storePagesService.getPublicHome(id).then((r: any) => r?.data ?? null).catch(() => null),
    ]);
    // Where the time goes (visible in the browser network tab / curl -i), so a slow first visit can be traced to the store lookup or to the theme + home page.
    res.setHeader('Server-Timing', `store;dur=${t1 - t0}, themehome;dur=${Date.now() - t1}`);
    return { success: true, data: { store, theme, home } };
  }

// Registered BEFORE 'public/:slug' — a static path segment must be matched
  // first, or Nest would swallow 'resolve-domain' as `:slug`.
  @UseInterceptors(PublicCacheInterceptor)
  @Throttle(PUBLIC_BROWSE_LIMIT)
  @PublicCache(15, visitorCountry)
  @Get('public/resolve-domain')
  async resolveStoreByDomain(@Req() req: any, @Query('host') host: string) {
    return this.storeService.getPublicStoreByDomain(host, req.ip);
  }

  // The only visitor-dependent field in this response is `cookieBannerEnabled` (EU/UK region scoping, from the IP), so the
  // cache key carries the visitor's country — never one visitor's region decision served to another.
  @UseInterceptors(PublicCacheInterceptor)
  @Throttle(PUBLIC_BROWSE_LIMIT)
  @PublicCache(15, visitorCountry)
  @Get('public/:slug')
  async getPublicStore(@Req() req: any, @Param('slug') slug: string) {
    return this.storeService.getPublicStore(slug, req.ip);
  }

  // Real Shopify "data sale opt-out request" — the storefront's "Do Not Sell
  // My Personal Information" dialog submit action (see
  // the theme footers). Same lightweight rate-limit posture
  // as `verify-password` above — a visibility/disclosure feature, not an
  // account-security boundary.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('public/:storeId/privacy-requests')
  async submitPrivacyRequest(@Param('storeId') storeId: string, @Body() body: { email: string }) {
    return this.storeService.submitPrivacyRequest(storeId, body?.email ?? '');
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('settings.general.manage')
  @AuditStoreWrites('privacy_request', 'customers')
  @Patch(':storeId/privacy-requests/:requestId/complete')
  async completePrivacyRequest(@Req() req: any, @Param('storeId') storeId: string, @Param('requestId') requestId: string) {
    return this.storeService.completePrivacyRequest(actingSellerId(req.user), storeId, requestId);
  }

  // Storefront password-gate submission — a visibility convenience, not an
  // account-security boundary (see `Store.storePasswordHash`'s schema doc
  // comment), so this only needs the same lightweight rate limiting every
  // other unauthenticated write in this codebase uses, not a full lockout
  // mechanism.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post(['public/:storeId/verify-password', ':storeId/storefront-password/verify'])
  async verifyStorePassword(@Param('storeId') storeId: string, @Body() body: { password: string }) {
    return this.storeService.verifyStorePassword(storeId, body?.password ?? '');
  }

  // Plain text, not the standard `{success, data}` JSON envelope — a
  // crawler expects a literal robots.txt body. See
  // `StoreService.getPublicStoreRobotsTxt`'s own doc comment for the
  // disclosed gap on actually routing `<slug>.solvexo.store/robots.txt`
  // here (same category as the Custom Domain TLS caveat elsewhere in this
  // codebase) — this endpoint itself is the complete application-layer half.
  @SkipThrottle()
  @Get('public/:storeId/robots.txt')
  async getPublicStoreRobotsTxt(@Param('storeId') storeId: string, @Res() res: Response) {
    const body = await this.storeService.getPublicStoreRobotsTxt(storeId);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(body);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @UseInterceptors(PublicCacheInterceptor)
  @Throttle(PUBLIC_BROWSE_LIMIT)
  @PublicCache(15)
  @Get('public/:storeId/products')
  async getPublicStoreProducts(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @Query() query: any,
  ) {
    return this.storeService.getPublicStoreProducts(storeId, query, req.user?.userId ?? null);
  }

  @UseInterceptors(PublicCacheInterceptor)
  @Throttle(PUBLIC_BROWSE_LIMIT)
  @PublicCache(15)
  @Get('public/:storeId/filters')
  async getPublicStoreFilters(@Param('storeId') storeId: string) {
    return this.storeService.getPublicStoreFilters(storeId);
  }


  // ── Customers (staff-facing) ─────────────────────────────────────────────

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('customers.view')
  @Get(':storeId/customers')
  async getStoreCustomers(@Req() req: any, @Param('storeId') storeId: string, @Query() query: any) {
    return this.storeService.getStoreCustomers(actingSellerId(req.user), storeId, query);
  }

  // Registered BEFORE ':customerId' — a literal 'export' segment must be
  // matched first, same static-before-parameterized precedent used
  // elsewhere in this controller (e.g. 'public/resolve-domain').
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('customers.export')
  @Get(':storeId/customers/export')
  async exportStoreCustomers(@Req() req: any, @Param('storeId') storeId: string, @Query() query: any, @Res() res: Response) {
    const csv = await this.storeService.exportStoreCustomers(actingSellerId(req.user), storeId, query);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="customers-${storeId}.csv"`);
    res.send(csv);
  }

  // Bulk CSV import (literal segments, declared before the ':customerId' routes).
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('customers.edit')
  @Get(':storeId/customers/import-template')
  async customersImportTemplate() {
    return buildTemplatePayload('customers-import-template.csv', CUSTOMER_IMPORT_COLUMNS);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('customers.edit')
  @AuditStoreWrites('customer', 'customers')
  @Post(':storeId/customers/import')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }))
  async importStoreCustomers(@Req() req: any, @Param('storeId') storeId: string, @UploadedFile() file: any, @Body() body: any) {
    // Multipart text field set by the import screen's optional consent box.
    return this.storeService.importStoreCustomers(actingSellerId(req.user), storeId, readUploadedCsv(file), req.ip, req.headers['user-agent'], String(body?.consentConfirmed) === 'true');
  }

  // Real "Create customer profile" — the Tier-2 audit's disclosed gap
  // (edit existed, no seller-initiated create). See
  // StoreService.createStoreCustomer's own doc comment.
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('customers.edit')
  @Post(':storeId/customers')
  async createStoreCustomer(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @Body() dto: { name?: string; email: string; phone?: string; marketingConsent?: boolean },
  ) {
    return this.storeService.createStoreCustomer(actingSellerId(req.user), storeId, dto, req.ip, req.headers['user-agent']);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('customers.edit')
  @Post(':storeId/customers/bulk-tag')
  async bulkTagCustomers(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: BulkTagCustomersDto) {
    return this.storeService.bulkTagCustomers(actingSellerId(req.user), storeId, dto, req.ip, req.headers['user-agent']);
  }

  // Bulk "Subscribe / Unsubscribe from email marketing" — consent rules in StoreService.bulkSetCustomerMarketing.
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('customers.edit')
  @AuditStoreWrites('customers', 'customers')
  @Post(':storeId/customers/bulk-marketing')
  async bulkCustomerMarketing(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: BulkCustomerMarketingDto) {
    return this.storeService.bulkSetCustomerMarketing(actingSellerId(req.user), storeId, dto, req.ip, req.headers['user-agent']);
  }

  // Shopify "Merge customers" (cannot be undone) — rules in StoreService.mergeStoreCustomers.
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('customers.edit')
  @AuditStoreWrites('customers', 'customers')
  @Post(':storeId/customers/merge')
  async mergeCustomers(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: MergeCustomersDto) {
    return this.storeService.mergeStoreCustomers(actingSellerId(req.user), storeId, dto, req.ip, req.headers['user-agent']);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('customers.edit')
  @AuditStoreWrites('customers', 'customers')
  @Patch(':storeId/customers/bulk-archive')
  async bulkArchiveCustomers(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: BulkArchiveCustomersDto) {
    return this.storeService.bulkArchiveCustomers(actingSellerId(req.user), storeId, dto, req.ip, req.headers['user-agent']);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('customers.edit')
  @Patch(':storeId/customers/:customerId')
  async updateStoreCustomer(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @Param('customerId') customerId: string,
    @Body() dto: UpdateStoreCustomerDto,
  ) {
    return this.storeService.updateStoreCustomer(actingSellerId(req.user), storeId, customerId, dto, req.ip, req.headers['user-agent']);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('customers.edit')
  @Patch(':storeId/customers/:customerId/meta')
  async updateStoreCustomerMeta(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @Param('customerId') customerId: string,
    @Body() dto: { tags?: string[]; notes?: string; marketingOptIn?: boolean; taxExempt?: boolean },
  ) {
    return this.storeService.updateStoreCustomerMeta(actingSellerId(req.user), storeId, customerId, dto, req.ip, req.headers['user-agent']);
  }

  // Real GDPR "right to access" — a downloadable JSON bundle of everything
  // THIS store holds about one customer. See StoreService.exportCustomerData's
  // own doc comment for exactly what is/isn't included and why.
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('customers.export')
  @Get(':storeId/customers/:customerId/export-data')
  async exportCustomerData(@Req() req: any, @Param('storeId') storeId: string, @Param('customerId') customerId: string, @Res() res: Response) {
    const bundle = await this.storeService.exportCustomerData(actingSellerId(req.user), storeId, customerId);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="customer-${customerId}-data.json"`);
    res.send(JSON.stringify(bundle, null, 2));
  }

  // Real GDPR "right to erasure" — scoped to this store's own data only, not
  // the buyer's shared platform identity. See StoreService.eraseCustomerData's
  // own doc comment for the full, deliberate boundary.
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('customers.edit')
  @Post(':storeId/customers/:customerId/erase-data')
  async eraseCustomerData(@Req() req: any, @Param('storeId') storeId: string, @Param('customerId') customerId: string) {
    return this.storeService.eraseCustomerData(actingSellerId(req.user), storeId, customerId, req.ip, req.headers['user-agent']);
  }
}