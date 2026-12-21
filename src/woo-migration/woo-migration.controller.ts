/* eslint-disable prettier/prettier */
import { Body, Controller, Delete, Get, Param, Post, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { WooMigrationService, WooMoveActor } from './woo-migration.service';
import { UPLOAD_MAX_BYTES } from './woo-files';

type ConnectBody = { siteUrl?: string; consumerKey?: string; consumerSecret?: string };
const uploadInterceptor = FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: UPLOAD_MAX_BYTES, files: 1 } });

/** Seller → Settings → Move from WordPress (WooCommerce). The store's owner, or staff whose role has store_moves.manage (the guard pins staff to their own store). */
@ApiTags('WooCommerce move')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@RequirePermission('store_moves.manage')
@Controller('api/stores/:storeId/woo-migration')
export class WooMigrationController {
  constructor(private readonly svc: WooMigrationService) {}

  private actor(req: any): WooMoveActor { return { kind: 'seller', sellerId: String(actingSellerId(req.user)), name: req.user?.name }; }

  @Get()
  get(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.get(storeId, this.actor(req)); }

  @Post('connect')
  connect(@Req() req: any, @Param('storeId') storeId: string, @Body() body: ConnectBody) { return this.svc.connect(storeId, this.actor(req), body ?? {}); }

  @Post('upload')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(uploadInterceptor)
  upload(@Req() req: any, @Param('storeId') storeId: string, @UploadedFile() file: Express.Multer.File, @Body() body: { kind?: string }) {
    return this.svc.upload(storeId, this.actor(req), file, body?.kind ?? '');
  }

  @Post('start')
  start(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { catchUp?: boolean }) { return this.svc.start(storeId, this.actor(req), { catchUp: body?.catchUp === true }); }

  @Get('report')
  report(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.report(storeId, this.actor(req)); }

  @Get('invites/preview')
  invitePreview(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.invitePreview(storeId, this.actor(req)); }

  @Post('invites')
  invites(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.startInvites(storeId, this.actor(req)); }

  @Post('source-address')
  sourceAddress(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { ip?: string }) { return this.svc.setSourceAddress(storeId, this.actor(req), { ip: typeof body?.ip === 'string' ? body.ip : '' }); }

  @Post('default-zone')
  defaultZone(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.createDefaultZone(storeId, this.actor(req)); }

  @Delete()
  disconnect(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.disconnect(storeId, this.actor(req)); }
}

/** Super Admin → Sales Ops: the onboarding team runs the move for a seller, with the seller's go-ahead. */
@ApiTags('Admin WooCommerce move')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('admin')
@RequirePermission('sales.manage')
@Controller('api/admin/woo-migrations')
export class AdminWooMigrationController {
  constructor(private readonly svc: WooMigrationService) {}

  private actor(req: any): WooMoveActor { return { kind: 'admin', adminId: String(req.user?.userId), name: req.user?.name }; }

  @Get()
  list() { return this.svc.listAll(); }

  @Get(':storeId')
  get(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.get(storeId, this.actor(req)); }

  @Post(':storeId/connect')
  connect(@Req() req: any, @Param('storeId') storeId: string, @Body() body: ConnectBody) { return this.svc.connect(storeId, this.actor(req), body ?? {}); }

  @Post(':storeId/upload')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(uploadInterceptor)
  upload(@Req() req: any, @Param('storeId') storeId: string, @UploadedFile() file: Express.Multer.File, @Body() body: { kind?: string }) {
    return this.svc.upload(storeId, this.actor(req), file, body?.kind ?? '');
  }

  @Post(':storeId/start')
  start(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { catchUp?: boolean }) { return this.svc.start(storeId, this.actor(req), { catchUp: body?.catchUp === true }); }

  @Get(':storeId/report')
  report(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.report(storeId, this.actor(req)); }

  @Get(':storeId/invites/preview')
  invitePreview(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.invitePreview(storeId, this.actor(req)); }

  @Post(':storeId/invites')
  invites(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.startInvites(storeId, this.actor(req)); }

  @Post(':storeId/source-address')
  sourceAddress(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { ip?: string }) { return this.svc.setSourceAddress(storeId, this.actor(req), { ip: typeof body?.ip === 'string' ? body.ip : '' }); }

  @Post(':storeId/default-zone')
  defaultZone(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.createDefaultZone(storeId, this.actor(req)); }

  @Delete(':storeId')
  disconnect(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.disconnect(storeId, this.actor(req)); }
}
