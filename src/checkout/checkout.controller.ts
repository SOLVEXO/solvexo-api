// import {
//     Controller,
//     Get,
//     Post,
//     Put,
//     Delete,
//     Body,
//     Param,
//     Req,
//     Query
// } from '@nestjs/common';

// import { AuthGuard } from '@nestjs/passport';
// import { UseGuards } from '@nestjs/common';
// import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
// import { Roles } from '../auth/decorators/roles.decorator'
// import { RolesGuard } from '../auth/guards/roles.guard';
// import { checkoutService } from './checkout.service';

// @Controller('api/checkout')
// export class checkoutController {
//     constructor(private readonly checkoutService: checkoutService) { }

//     // checkout.controller.ts

// @Post('addShippingZone')
// async addShippingZone(
//   @Body() body: any
// ) {

//   return this.checkoutService.addShippingZone(body);

// }

// // shipping-zone.controller.ts

// @Get('getShippingZones')
// async getShippingZones() {

//   return this.checkoutService.getShippingZones();

// }

// @UseGuards(JwtAuthGuard, RolesGuard)
// @Post('createCheckout')
//   async createCheckout(
//     @Req() req: any,
//     @Body() body: any
//   ) {
//   const { userId } = req.user;

//     return this.checkoutService.createCheckout(userId, body);
//   }

//   @UseGuards(JwtAuthGuard, RolesGuard)
// @Post('addShippingInCheckout')
//   async addShippingInCheckout(
//     @Req() req: any,
//     @Body() body: any
//   ) {
//   const { userId } = req.user;

//     return this.checkoutService.addShippingInCheckout(userId, body);
//   }

//   @UseGuards(JwtAuthGuard, RolesGuard)
// @Post('changeCheckoutAddress')
//   async changeCheckoutAddress(
//     @Req() req: any,
//     @Body() body: any
//   ) {
//   const { userId } = req.user;

//     return this.checkoutService.changeCheckoutAddress(userId, body);
//   }

//   @UseGuards(JwtAuthGuard, RolesGuard)
// @Get('getCheckout')
// async getCheckout(
//   @Req() req: any,
//   @Query('checkoutId') checkoutId: string,
// ) {
//   const { userId } = req.user;

//   return this.checkoutService.getCheckout(userId, checkoutId);
// }

// }

import {
  Controller,
  Post,
  Delete,
  Param,
  Req,
  UseGuards,
  Get,
  Query,
  Body,
  UseInterceptors,
  BadRequestException,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '@/auth/guards/optional-jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor';
import { CheckoutService } from './checkout.service';
import { ShippingEstimateDto } from './dto/shipping-estimate.dto';
import { Throttle } from '@nestjs/throttler';
import { BillingAccessGuard } from '../platform-plans/guards/billing-access.guard';
import { RequireActiveBilling } from '../platform-plans/decorators/require-active-billing.decorator';
import { DatabaseService } from '../database/databaseservice';
import { markStorefrontSession, readAnalyticsSessionId } from '../common/storefront-session.util';

@Controller('api/checkout')
export class CheckoutController {
  constructor(
    private readonly checkoutService: CheckoutService,
    private readonly databaseService: DatabaseService,
  ) {}

  // Idempotency-Key header (already-proven interceptor, used elsewhere in
  // this codebase) prevents a double-tap/retry from creating two separate
  // checkouts for the same buyer action — previously missing here entirely.
  @UseGuards(JwtAuthGuard, RolesGuard, BillingAccessGuard)
  @Roles('user')
  // Real checkout is blocked even during a still-running trial (not just
  // locked/trial_ended) — matches Shopify's own real trial ("private mode"
  // checkout until a plan is chosen). See RequireActiveBillingOptions'
  // own doc comment for why this option is checkout-only, never applied to
  // product/store-building routes.
  @RequireActiveBilling({ blockDuringTrial: true, audience: 'buyer' })
  @UseInterceptors(IdempotencyInterceptor)
  @Post('create-checkout')
  async createCheckout(@Req() req: any, @Body() body: any) {
    const { userId, storeId } = req.user;
    const result: any = await this.checkoutService.createCheckout(userId, body, storeId);
    // Online-store funnel: this visit reached checkout; remember it on the checkout so the order marks it converted.
    const sessionId = readAnalyticsSessionId(body);
    const checkout = result?.data?.checkout;
    const checkoutStoreId = checkout?.items?.[0]?.storeId;
    if (sessionId && checkout?._id && checkoutStoreId) {
      const repos = this.databaseService.repositories;
      void repos.checkoutModel.updateOne({ _id: checkout._id }, { analyticsSessionId: sessionId }).catch(() => undefined);
      void markStorefrontSession(repos.storefrontSessionModel, String(checkoutStoreId), sessionId, { reachedCheckout: true, userId });
    }
    return result;
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Delete('delete-checkout/:checkoutId')
  async deleteCheckout(
    @Req() req: any,
    @Param('checkoutId') checkoutId: string,
  ) {
    const { userId } = req.user;
    return this.checkoutService.deleteCheckout(userId, checkoutId);
  }

  // Public: the cart page's "Estimated shipping", for a guest too. Read-only; the real rate is set again at checkout.
  @Post('shipping-estimate')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async shippingEstimate(@Body() dto: ShippingEstimateDto) {
    return this.checkoutService.estimateShipping(dto);
  }

  // Optional login: a logged-in buyer's active cart (weight / subtotal) decides which weight- or price-based
  // rate tier applies; an anonymous caller just gets the zones priced for an empty cart.
  @UseGuards(OptionalJwtAuthGuard)
  @Get('getShippingZones')
  async getShippingZones(@Req() req: any, @Query('storeId') storeId?: string, @Query('currency') currency?: string) {
    return this.checkoutService.getShippingZones(storeId, currency, req.user?.userId ?? null);
  }

  /** Real live carrier rates (see CheckoutService.getLiveShippingRates's own
   *  doc comment) — an additional option next to the flat zone list above,
   *  `data: null` whenever a live quote isn't available for any reason. */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Get('live-shipping-rates')
  async getLiveShippingRates(@Req() req: any, @Query('storeId') storeId: string, @Query('addressId') addressId?: string) {
    if (!storeId) throw new BadRequestException('storeId is required');
    return this.checkoutService.getLiveShippingRates(req.user.userId, storeId, addressId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('addShippingInCheckout')
  async addShippingInCheckout(@Req() req: any, @Body() body: any) {
    const { userId } = req.user;

    return this.checkoutService.addShippingInCheckout(userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('apply-coupon')
  async applyCoupon(@Req() req: any, @Body() body: any) {
    const { userId } = req.user;
    return this.checkoutService.applyCoupon(userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Delete('remove-coupon/:checkoutId')
  async removeCoupon(@Req() req: any, @Param('checkoutId') checkoutId: string, @Query('code') code?: string) {
    const { userId } = req.user;
    return this.checkoutService.removeCoupon(userId, { checkoutId, code: typeof code === 'string' ? code : undefined });
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('apply-gift-card')
  async applyGiftCard(@Req() req: any, @Body() body: any) {
    const { userId } = req.user;
    return this.checkoutService.applyGiftCard(userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('custom-fields')
  async setCustomFields(@Req() req: any, @Body() body: any) {
    return this.checkoutService.setCustomFields(req.user.userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('customer-note')
  async setCustomerNote(@Req() req: any, @Body() body: any) {
    return this.checkoutService.setCustomerNote(req.user.userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Get('whatsapp-updates/:checkoutId')
  async getWhatsAppUpdates(@Req() req: any, @Param('checkoutId') checkoutId: string) {
    return this.checkoutService.getWhatsAppUpdates(req.user.userId, checkoutId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('whatsapp-updates')
  async setWhatsAppUpdates(@Req() req: any, @Body() body: any) {
    return this.checkoutService.setWhatsAppUpdates(req.user.userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('tip')
  async setTip(@Req() req: any, @Body() body: any) {
    return this.checkoutService.setTip(req.user.userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('billing-address')
  async setBillingAddress(@Req() req: any, @Body() body: any) {
    return this.checkoutService.setBillingAddress(req.user.userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('b2b-po-number')
  async setB2BPoNumber(@Req() req: any, @Body() body: any) {
    return this.checkoutService.setB2BPoNumber(req.user.userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('apply-store-credit')
  async applyStoreCredit(@Req() req: any, @Body() body: any) {
    const { userId } = req.user;
    return this.checkoutService.applyStoreCredit(userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Delete('remove-store-credit/:checkoutId')
  async removeStoreCredit(@Req() req: any, @Param('checkoutId') checkoutId: string) {
    const { userId } = req.user;
    return this.checkoutService.removeStoreCredit(userId, { checkoutId });
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Delete('remove-gift-card/:checkoutId')
  async removeGiftCard(@Req() req: any, @Param('checkoutId') checkoutId: string, @Query('code') code?: string) {
    const { userId } = req.user;
    return this.checkoutService.removeGiftCard(userId, { checkoutId, code: typeof code === 'string' ? code : undefined });
  }
}
