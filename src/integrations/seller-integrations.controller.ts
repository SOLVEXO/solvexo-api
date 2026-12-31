/* eslint-disable prettier/prettier */
import { BadRequestException, Body, Controller, Delete, Get, Headers, Param, Patch, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { MemberTwoFactorService } from '../auth/member-two-factor.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { StoreIntegrationsService } from './store-integrations.service';
import { ShippingSettingsDto } from '../shipping-rates/dto/shipping-settings.dto';
import { CreateOnboardingLinkDto } from '../stripe-connect/dto/create-onboarding-link.dto';
import { WhatsAppSetupService } from './whatsapp-setup.service';
import { STORE_INTEGRATION_PROVIDERS, STORE_INTEGRATION_TYPES, StoreIntegrationProvider, StoreIntegrationType } from './schemas/store-integration.schema';

/**
 * Seller-facing management API for this store's payment/WhatsApp
 * integrations — same guard + ownership-check shape as
 * `SellerSeoIntegrationsController`, this module's direct template (see the
 * Phase 1 audit and Phase 2 design doc §2). `storeId` is a route param but
 * is never trusted on its own — every method re-verifies `store.sellerId ===
 * req.user.userId` server-side before touching anything.
 *
 * Gated on `settings.payments.manage` — the real Store Settings "Manage
 * payments settings" permission (which checkout payment providers are
 * configured/enabled), split out from Finance's `finance.payments.manage`
 * (the seller's own Stripe Connect payout account, see
 * StripeConnectController) after a review confirmed Shopify treats these as
 * two distinct permissions. Still covers every integration TYPE
 * (payment/whatsapp/tax/shipping), not only payment providers, since this
 * one generic `:type/:provider` route has no way to split by type at the
 * route level — a disclosed, smaller simplification independent of the
 * payments-vs-payouts split above.
 */
@ApiTags('Seller Integrations')
@ApiBearerAuth('accessToken')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@RequirePermission('settings.payments.manage')
@Controller('api/store/:storeId/integrations')
export class SellerIntegrationsController {
  constructor(private readonly service: StoreIntegrationsService, private readonly memberTwoFactor: MemberTwoFactorService, private readonly whatsAppSetup: WhatsAppSetupService) {}

  /** The WhatsApp card: connection, each message's template state and the latest messages with what happened to them. */
  @Get('whatsapp/status')
  async whatsAppStatus(@Param('storeId') storeId: string, @Req() req: any) {
    await this.service.assertStoreAccess(storeId, actingSellerId(req.user));
    return this.whatsAppSetup.status(storeId);
  }

  /** "Finish setup" / "Create templates": safe to press again. */
  @Post('whatsapp/setup')
  async whatsAppFinishSetup(@Param('storeId') storeId: string, @Req() req: any) {
    await this.service.assertStoreAccess(storeId, actingSellerId(req.user));
    await this.whatsAppSetup.setup(storeId);
    return this.whatsAppSetup.status(storeId);
  }

  @Get()
  list(@Param('storeId') storeId: string, @Req() req: any) {
    return this.service.list(storeId, actingSellerId(req.user));
  }

  @Get('manual-methods')
  async listManual(@Param('storeId') storeId: string, @Req() req: any) {
    await this.service.assertStoreAccess(storeId, actingSellerId(req.user));
    return { success: true, data: await this.service.listManualMethods(storeId) };
  }

  @Post('manual-methods')
  createManual(@Param('storeId') storeId: string, @Body() body: any, @Req() req: any) {
    return this.service.createManualMethod(storeId, actingSellerId(req.user), body);
  }

  @Patch('manual-methods/:methodId')
  updateManual(@Param('storeId') storeId: string, @Param('methodId') methodId: string, @Body() body: any, @Req() req: any) {
    return this.service.updateManualMethod(storeId, actingSellerId(req.user), methodId, body);
  }

  @Delete('manual-methods/:methodId')
  deleteManual(@Param('storeId') storeId: string, @Param('methodId') methodId: string, @Req() req: any) {
    return this.service.deleteManualMethod(storeId, actingSellerId(req.user), methodId);
  }

  // WhatsApp order messages: per-event switches + template manager (Meta message templates of the connected WABA).
  @Get('whatsapp/notifications')
  whatsAppNotifications(@Param('storeId') storeId: string, @Req() req: any) {
    return this.service.getWhatsAppNotifications(storeId, actingSellerId(req.user));
  }

  @Put('whatsapp/notifications')
  updateWhatsAppNotification(@Param('storeId') storeId: string, @Body() body: any, @Req() req: any) {
    return this.service.updateWhatsAppNotification(storeId, actingSellerId(req.user), body);
  }

  @Get('whatsapp/templates')
  whatsAppTemplates(@Param('storeId') storeId: string, @Req() req: any) {
    return this.service.listWhatsAppTemplates(storeId, actingSellerId(req.user));
  }

  @Post('whatsapp/templates')
  createWhatsAppTemplate(@Param('storeId') storeId: string, @Body() body: any, @Req() req: any) {
    return this.service.createWhatsAppTemplate(storeId, actingSellerId(req.user), body);
  }

  @Delete('whatsapp/templates/:name')
  deleteWhatsAppTemplate(@Param('storeId') storeId: string, @Param('name') name: string, @Req() req: any) {
    return this.service.deleteWhatsAppTemplate(storeId, actingSellerId(req.user), name);
  }

  /** Stripe Standard rail: Stripe-hosted onboarding for the seller's OWN Stripe account (direct charges). */
  @Post('stripe_standard/onboarding-link')
  startStripeStandard(@Param('storeId') storeId: string, @Body() body: CreateOnboardingLinkDto, @Req() req: any) {
    return this.service.startStripeStandard(storeId, actingSellerId(req.user), body.refreshUrl, body.returnUrl);
  }

  @Post('stripe_standard/sync')
  syncStripeStandard(@Param('storeId') storeId: string, @Req() req: any) {
    return this.service.syncStripeStandard(storeId, actingSellerId(req.user));
  }

  @Post(':type/:provider/connect')
  async connect(
    @Headers('x-step-up') stepUp: string | undefined,
    @Param('storeId') storeId: string,
    @Param('type') type: string,
    @Param('provider') provider: string,
    @Body() body: Record<string, any>,
    @Req() req: any,
  ) {
    if (!STORE_INTEGRATION_TYPES.includes(type as StoreIntegrationType)) {
      throw new BadRequestException(`Unknown integration type "${type}"`);
    }
    if (!STORE_INTEGRATION_PROVIDERS.includes(provider as StoreIntegrationProvider)) {
      throw new BadRequestException(`Unknown provider "${provider}"`);
    }
    // Payment / courier credentials are sensitive: members who use two-factor must have just proved it (x-step-up token).
    await this.memberTwoFactor.assertStepUp(req.user.role === 'staff' ? 'staff' : 'seller', String(req.user.userId ?? req.user.sub), stepUp);
    return this.service.connect(storeId, actingSellerId(req.user), type as StoreIntegrationType, provider as StoreIntegrationProvider, body ?? {});
  }

  /** Pakistani courier defaults: pickup/return address, preferred courier, default parcel weight. */
  @Get('couriers/settings')
  courierSettings(@Param('storeId') storeId: string, @Req() req: any) {
    return this.service.getCourierSettings(storeId, actingSellerId(req.user));
  }

  @Put('couriers/settings')
  saveCourierSettings(@Param('storeId') storeId: string, @Body() body: any, @Req() req: any) {
    return this.service.saveCourierSettings(storeId, actingSellerId(req.user), body ?? {});
  }

  /** Shopify "Packages" + live-rate handling fee for the connected Shippo account. */
  @Put('shipping/settings')
  updateShippingSettings(@Param('storeId') storeId: string, @Body() body: ShippingSettingsDto, @Req() req: any) {
    return this.service.updateShippingSettings(storeId, actingSellerId(req.user), body);
  }

  @Post(':id/test')
  test(@Param('storeId') storeId: string, @Param('id') id: string, @Req() req: any) {
    return this.service.test(storeId, actingSellerId(req.user), id);
  }

  @Patch(':id')
  update(
    @Param('storeId') storeId: string,
    @Param('id') id: string,
    @Body() body: { isEnabledForCheckout?: boolean; displayName?: string; webhookSecret?: string },
    @Req() req: any,
  ) {
    return this.service.update(storeId, actingSellerId(req.user), id, body ?? {});
  }

  @Delete(':id')
  disconnect(@Param('storeId') storeId: string, @Param('id') id: string, @Req() req: any) {
    return this.service.disconnect(storeId, actingSellerId(req.user), id);
  }
}
