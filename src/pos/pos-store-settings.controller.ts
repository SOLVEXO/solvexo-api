/* eslint-disable prettier/prettier */
import { Controller, Get, Param, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { Body, Headers, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { FeatureFlagGuard } from '../admin-config/guards/feature-flag.guard';
import { RequireFeature } from '../admin-config/decorators/require-feature.decorator';
import { PosAuthGuard } from './guards/pos-auth.guard';
import { PosDeviceScopeInterceptor } from './pos-device-scope';
import { PosStoreSettingsService } from './pos-store-settings.service';

/** Store identity for the till (name + logo as the web storefront shows them). Same prefix, guards and device scope as the other `api/pos/store` routes. */
@ApiTags('POS store')
@ApiBearerAuth()
@UseGuards(FeatureFlagGuard)
@UseInterceptors(PosDeviceScopeInterceptor)
@RequireFeature('posMode')
@Controller('api/pos/store')
export class PosStoreSettingsController {
  constructor(private readonly settings: PosStoreSettingsService) {}

  // Any signed-in till or registered device of the store (read-only; the PIN screen shows it before anyone signs in).
  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get('branding/:storeId')
  branding(@Req() req: any, @Param('storeId') s: string) { return this.settings.getBranding(req, s); }

  // P3: the store's label designs. Any till reads them; managers / the owner replace them (the `catalog.edit` action; the server decides).
  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get('label-templates/:storeId')
  labelTemplates(@Req() req: any, @Param('storeId') s: string) { return this.settings.getLabelTemplates(req, s); }

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Put('label-templates/:storeId')
  putLabelTemplates(@Req() req: any, @Param('storeId') s: string, @Body() b: any, @Headers('x-pos-employee-token') e?: string) { return this.settings.putLabelTemplates(req, s, b, { employee: e }); }

  // L6: the store's custom sell-screen tiles (any till reads; managers / the owner replace) and best-seller suggestions (read-only, never auto-applied).
  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get('home-grid/:storeId')
  homeGrid(@Req() req: any, @Param('storeId') s: string) { return this.settings.getHomeGrid(req, s); }

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Put('home-grid/:storeId')
  putHomeGrid(@Req() req: any, @Param('storeId') s: string, @Body() b: any, @Headers('x-pos-employee-token') e?: string) { return this.settings.putHomeGrid(req, s, b, { employee: e }); }

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get('home-grid/:storeId/suggestions')
  homeGridSuggestions(@Req() req: any, @Param('storeId') s: string) { return this.settings.homeGridSuggestions(req, s); }

  // L7: weighing-scale label rules (any till reads, with the barcode-collision report; managers / the owner replace them).
  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get('scale/:storeId')
  scale(@Req() req: any, @Param('storeId') s: string) { return this.settings.getScale(req, s); }

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Put('scale/:storeId')
  putScale(@Req() req: any, @Param('storeId') s: string, @Body() b: any, @Headers('x-pos-employee-token') e?: string) { return this.settings.putScale(req, s, b, { employee: e }); }

  // L8: restaurant mode setup (floor plan, kitchen stations). Any till reads; the owner / settings.store.edit writes.
  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get('restaurant/:storeId')
  restaurant(@Req() req: any, @Param('storeId') s: string) { return this.settings.getRestaurant(req, s); }

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Put('restaurant/:storeId')
  putRestaurant(@Req() req: any, @Param('storeId') s: string, @Body() b: any, @Headers('x-pos-employee-token') e?: string) { return this.settings.putRestaurant(req, s, b, { employee: e }); }

  // FIX-4: a line already sent to the kitchen was voided on the till with a manager's approval — the server keeps the audit entry (reason required).
  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Post('restaurant/:storeId/kitchen-void')
  kitchenVoid(@Req() req: any, @Param('storeId') s: string, @Body() b: any, @Headers('x-pos-employee-token') e?: string, @Headers('x-pos-approver-token') a?: string) { return this.settings.kitchenVoid(req, s, b, { employee: e, approver: a }); }
}
