/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { DatabaseService } from '../database/databaseservice';
import { WhatsAppInboxService } from './whatsapp-inbox.service';

@ApiTags('WhatsApp inbox')
@ApiBearerAuth('accessToken')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@Controller('api/store/:storeId/whatsapp-inbox')
export class WhatsAppInboxController {
  constructor(private readonly inbox: WhatsAppInboxService, private readonly db: DatabaseService) {}

  private async own(req: any, storeId: string) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, actingSellerId(req.user));
  }

  @RequirePermission('messaging.view', 'messaging.manage')
  @Get()
  async list(@Req() req: any, @Param('storeId') storeId: string) {
    await this.own(req, storeId);
    return { success: true, data: await this.inbox.conversations(storeId) };
  }

  @RequirePermission('messaging.view', 'messaging.manage')
  @Get(':phone')
  async thread(@Req() req: any, @Param('storeId') storeId: string, @Param('phone') phone: string) {
    await this.own(req, storeId);
    return { success: true, data: await this.inbox.thread(storeId, phone, actingSellerId(req.user)) };
  }

  @RequirePermission('messaging.manage')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post(':phone/reply')
  async reply(@Req() req: any, @Param('storeId') storeId: string, @Param('phone') phone: string, @Body() body: any) {
    await this.own(req, storeId);
    return { success: true, data: await this.inbox.reply(storeId, phone, body?.text) };
  }
}
