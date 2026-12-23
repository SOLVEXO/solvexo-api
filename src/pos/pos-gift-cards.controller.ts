/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Headers, Param, Post, Query, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { FeatureFlagGuard } from '../admin-config/guards/feature-flag.guard';
import { RequireFeature } from '../admin-config/decorators/require-feature.decorator';
import { PosAuthGuard } from './guards/pos-auth.guard';
import { PosEntitlementGuard } from './guards/pos-entitlement.guard';
import { PosDeviceScopeInterceptor } from './pos-device-scope';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor';
import { PosGiftCardsService } from './pos-gift-cards.service';
import { PosPromotionsService } from './pos-promotions.service';

/** L5 — gift cards at the till (balance, sell/activate, top-up, redeem as a tender, reverse) and the promotions cache. See GIFT_CARDS_POS_ADMIN_API.md. */
@ApiTags('POS gift cards and promotions')
@ApiBearerAuth()
@UseGuards(FeatureFlagGuard)
@UseInterceptors(PosDeviceScopeInterceptor)
@RequireFeature('posMode')
@Controller('api/pos')
export class PosGiftCardsController {
  constructor(private readonly cards: PosGiftCardsService, private readonly promos: PosPromotionsService) {}

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get('gift-cards/:storeId/balance')
  balance(@Req() req: any, @Param('storeId') s: string, @Query('code') code: string, @Headers('x-pos-employee-token') e?: string) { return this.cards.balance(req, s, code, e); }

  @UseGuards(PosAuthGuard, RolesGuard, PosEntitlementGuard) @Roles('seller') @UseInterceptors(IdempotencyInterceptor) @Post('gift-cards/:storeId/sell')
  sell(@Req() req: any, @Param('storeId') s: string, @Body() b: any, @Headers('x-pos-employee-token') e?: string) { return this.cards.sell(req, s, b, e); }

  @UseGuards(PosAuthGuard, RolesGuard, PosEntitlementGuard) @Roles('seller') @UseInterceptors(IdempotencyInterceptor) @Post('gift-cards/:storeId/activate')
  activate(@Req() req: any, @Param('storeId') s: string, @Body() b: any, @Headers('x-pos-employee-token') e?: string) { return this.cards.sell(req, s, { ...b, code: b?.code }, e); }

  @UseGuards(PosAuthGuard, RolesGuard, PosEntitlementGuard) @Roles('seller') @UseInterceptors(IdempotencyInterceptor) @Post('gift-cards/:storeId/topup')
  topup(@Req() req: any, @Param('storeId') s: string, @Body() b: any, @Headers('x-pos-employee-token') e?: string) { return this.cards.topUp(req, s, b, e); }

  @UseGuards(PosAuthGuard, RolesGuard, PosEntitlementGuard) @Roles('seller') @UseInterceptors(IdempotencyInterceptor) @Post('gift-cards/:storeId/redeem')
  redeem(@Req() req: any, @Param('storeId') s: string, @Body() b: any, @Headers('x-pos-employee-token') e?: string) { return this.cards.redeem(req, s, b, e); }

  @UseGuards(PosAuthGuard, RolesGuard, PosEntitlementGuard) @Roles('seller') @UseInterceptors(IdempotencyInterceptor) @Post('gift-cards/:storeId/reverse')
  reverse(@Req() req: any, @Param('storeId') s: string, @Body() b: any, @Headers('x-pos-employee-token') e?: string) { return this.cards.reverse(req, s, b, e); }

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get('sync/:storeId/promotions')
  promotions(@Req() req: any, @Param('storeId') s: string, @Query() q: any) { return this.promos.sync(req, s, q); }
}
