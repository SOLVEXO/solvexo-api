/* eslint-disable prettier/prettier */
import { Body, Controller, Delete, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { MigrationActor, ShopifyMigrationService } from './shopify-migration.service';

type ConnectBody = { shopDomain?: string; clientId?: string; secret?: string };

/** Seller → Settings → Move from Shopify. The store's owner, or staff whose role has store_moves.manage (the guard pins staff to their own store). */
@ApiTags('Shopify move')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@RequirePermission('store_moves.manage')
@Controller('api/stores/:storeId/shopify-migration')
export class ShopifyMigrationController {
  constructor(private readonly svc: ShopifyMigrationService) {}

  private actor(req: any): MigrationActor { return { kind: 'seller', sellerId: String(actingSellerId(req.user)), name: req.user?.name }; }

  @Get()
  get(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.get(storeId, this.actor(req)); }

  @Post('connect')
  connect(@Req() req: any, @Param('storeId') storeId: string, @Body() body: ConnectBody) { return this.svc.connect(storeId, this.actor(req), body ?? {}); }

  @Post('start')
  start(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { catchUp?: boolean }) { return this.svc.start(storeId, this.actor(req), { catchUp: body?.catchUp === true }); }

  @Get('report')
  report(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.report(storeId, this.actor(req)); }

  @Get('invites/preview')
  invitePreview(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.invitePreview(storeId, this.actor(req)); }

  @Post('invites')
  invites(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.startInvites(storeId, this.actor(req)); }

  @Post('default-zone')
  defaultZone(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.createDefaultZone(storeId, this.actor(req)); }

  @Delete()
  disconnect(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.disconnect(storeId, this.actor(req)); }
}

/** Super Admin → Sales Ops: the onboarding team runs the move for a seller, with the seller's go-ahead. */
@ApiTags('Admin Shopify move')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('admin')
@RequirePermission('sales.manage')
@Controller('api/admin/shopify-migrations')
export class AdminShopifyMigrationController {
  constructor(private readonly svc: ShopifyMigrationService) {}

  private actor(req: any): MigrationActor { return { kind: 'admin', adminId: String(req.user?.userId), name: req.user?.name }; }

  @Get()
  list() { return this.svc.listAll(); }

  @Get(':storeId')
  get(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.get(storeId, this.actor(req)); }

  @Post(':storeId/connect')
  connect(@Req() req: any, @Param('storeId') storeId: string, @Body() body: ConnectBody) { return this.svc.connect(storeId, this.actor(req), body ?? {}); }

  @Post(':storeId/start')
  start(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { catchUp?: boolean }) { return this.svc.start(storeId, this.actor(req), { catchUp: body?.catchUp === true }); }

  @Get(':storeId/report')
  report(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.report(storeId, this.actor(req)); }

  @Get(':storeId/invites/preview')
  invitePreview(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.invitePreview(storeId, this.actor(req)); }

  @Post(':storeId/invites')
  invites(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.startInvites(storeId, this.actor(req)); }

  @Post(':storeId/default-zone')
  defaultZone(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.createDefaultZone(storeId, this.actor(req)); }

  @Delete(':storeId')
  disconnect(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.disconnect(storeId, this.actor(req)); }
}
