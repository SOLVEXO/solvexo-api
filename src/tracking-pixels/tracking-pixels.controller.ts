/* eslint-disable prettier/prettier */
import { AuditStoreWrites } from '@/activity-log/audit-store-writes';
import { Controller, Delete, Get, Patch, Post, Put, Param, Body, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { TrackingPixelsService } from './tracking-pixels.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { UpdateTrackingPixelSettingsDto } from './dto/update-tracking-pixel-settings.dto';
import { MetaCapiService } from './meta-capi.service';
import { ReportMetaPurchaseDto, UpdateMetaCapiDto } from './dto/meta-capi.dto';

@ApiTags('Tracking Pixels')
@AuditStoreWrites('tracking_pixels', 'integrations')
@Controller('api/tracking-pixels')
export class TrackingPixelsController {
  constructor(private readonly trackingPixelsService: TrackingPixelsService, private readonly metaCapi: MetaCapiService) {}

  // ── Public — the storefront reads this on every page load ───────────────
  @Get(':storeId/public')
  async getPublicSettings(@Param('storeId') storeId: string) {
    const res = await this.trackingPixelsService.getPublicSettings(storeId);
    // Tells the browser whether to also report a purchase to our server (Meta Conversions API). No secret in it.
    const metaCapi = res.data.facebookPixelId ? await this.metaCapi.isEnabled(storeId).catch(() => false) : false;
    return { ...res, data: { ...res.data, metaCapi } };
  }

  // ── Seller-facing ─────────────────────────────────────────────────────────

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('settings.pixels.manage')
  @Get(':storeId')
  getSettings(@Req() req: any, @Param('storeId') storeId: string) {
    return this.trackingPixelsService.getSettings(actingSellerId(req.user), storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('settings.pixels.manage')
  @Get(':storeId/meta-capi')
  getMetaCapi(@Req() req: any, @Param('storeId') storeId: string) {
    return this.metaCapi.getStatus(actingSellerId(req.user), storeId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('settings.pixels.manage')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Put(':storeId/meta-capi')
  saveMetaCapi(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: UpdateMetaCapiDto) {
    return this.metaCapi.saveSettings(actingSellerId(req.user), storeId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('settings.pixels.manage')
  @Delete(':storeId/meta-capi')
  clearMetaCapi(@Req() req: any, @Param('storeId') storeId: string) {
    return this.metaCapi.clear(actingSellerId(req.user), storeId);
  }

  // ── Buyer: the storefront reports a finished purchase (only after the visitor accepted marketing cookies) ──
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post(':storeId/meta-capi/purchase')
  reportMetaPurchase(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: ReportMetaPurchaseDto) {
    return this.metaCapi.reportPurchase(req.user, storeId, dto, { ip: req.ip, userAgent: req.headers?.['user-agent'] });
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('settings.pixels.manage')
  @Patch(':storeId')
  updateSettings(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: UpdateTrackingPixelSettingsDto) {
    return this.trackingPixelsService.updateSettings(actingSellerId(req.user), storeId, dto);
  }
}
