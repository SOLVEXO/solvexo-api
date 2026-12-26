/* eslint-disable prettier/prettier */
import { AuditStoreWrites } from '@/activity-log/audit-store-writes';
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { PublicCache, PublicCacheInterceptor } from '../storefront/public-cache.interceptor';
import { PUBLIC_BROWSE_LIMIT } from '../storefront/public-throttle';
import { resolveCountryFromIp } from '../common/geo-locate.util';
import { resolveBuyerStoreScope } from '../common/store-scope.util';
import { PopupsBannersService } from './popups-banners.service';

/** Seller / staff side. Bodies are validated by `cleanCampaignInput` (allow-lists), not by class-validator DTOs. */
@ApiTags('Popups & banners')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@RequirePermission('onlinestore.content.manage')
@AuditStoreWrites('popup_campaign', 'settings')
@Controller('api/store-popups')
export class PopupsBannersController {
  constructor(private readonly service: PopupsBannersService) {}

  @Get(':storeId')
  list(@Req() req: any, @Param('storeId') storeId: string) { return this.service.list(storeId, actingSellerId(req.user)); }

  @Get(':storeId/:id')
  get(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) { return this.service.get(storeId, actingSellerId(req.user), id); }

  @Post(':storeId')
  create(@Req() req: any, @Param('storeId') storeId: string, @Body() body: any) { return this.service.create(storeId, actingSellerId(req.user), body ?? {}); }

  @Put(':storeId/:id')
  update(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: any) { return this.service.update(storeId, actingSellerId(req.user), id, body ?? {}); }

  @Patch(':storeId/:id/status')
  status(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: { status?: string }) { return this.service.setStatus(storeId, actingSellerId(req.user), id, String(body?.status ?? '')); }

  @Post(':storeId/:id/duplicate')
  duplicate(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) { return this.service.duplicate(storeId, actingSellerId(req.user), id); }

  @Delete(':storeId/:id')
  remove(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) { return this.service.remove(storeId, actingSellerId(req.user), id); }
}

/** Public: the storefront reads the live popups and reports views / clicks. Gated like every public store route (password stores). */
@ApiTags('Popups & banners (public)')
@Throttle(PUBLIC_BROWSE_LIMIT)
@Controller('api/public/store-popups')
export class PublicPopupsBannersController {
  constructor(private readonly service: PopupsBannersService) {}

  // The answer depends on the visitor's country (country targeting is judged here, like the store bootstrap), so the cache is keyed by it.
  @UseInterceptors(PublicCacheInterceptor)
  @PublicCache(15, (req: any) => resolveCountryFromIp(req.ip) ?? 'xx', { cdn: false })
  @Get(':storeId')
  list(@Req() req: any, @Param('storeId') storeId: string) { return this.service.listPublic(storeId, resolveCountryFromIp(req.ip)); }

  /** Signed-in customer only: which segment-targeted popups of this store the customer qualifies for (never the member list itself). */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get(':storeId/my-segments')
  mySegments(@Req() req: any, @Param('storeId') storeId: string) {
    const s = resolveBuyerStoreScope(req.user.storeId, storeId);
    return this.service.mySegmentMatches(s, String(req.user.userId ?? req.user.sub ?? ''));
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post(':storeId/:id/subscribe')
  subscribe(@Param('storeId') storeId: string, @Param('id') id: string, @Body() body: { email?: string }) { return this.service.subscribe(storeId, id, body?.email); }

  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @HttpCode(200)
  @Post(':storeId/:id/events')
  event(@Param('storeId') storeId: string, @Param('id') id: string, @Body() body: { type?: string }) { return this.service.recordEvent(storeId, id, String(body?.type ?? '')); }
}
