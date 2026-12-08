/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Param, Post, Query, Req, UseGuards, UsePipes, ValidationPipe } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { resolveBuyerStoreScope } from '../common/store-scope.util';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { DatabaseService } from '../database/databaseservice';
import { pageOf } from '../common/paging';
import { TicketsService } from './tickets.service';

class CheckInDto { @IsString() @IsNotEmpty() @MaxLength(60) code: string }

@ApiTags('Tickets (buyer)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('user')
@Controller('api/tickets/me')
export class BuyerTicketsController {
  constructor(private readonly svc: TicketsService) {}

  @Get()
  list(@Req() req: any, @Query('storeId') storeId: string) {
    return this.svc.listMine(resolveBuyerStoreScope(req.user.storeId, storeId), req.user.userId);
  }
}

/** Seller and door staff. Permissions: digital.view (look) / digital.manage (check people in). */
@ApiTags('Tickets (seller)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@Controller('api/tickets/store/:storeId')
export class SellerTicketsController {
  constructor(private readonly svc: TicketsService, private readonly db: DatabaseService) {}
  private own = (req: any, storeId: string) => verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel as any, storeId, actingSellerId(req.user));

  @Get() @RequirePermission('digital.view')
  async list(@Req() req: any, @Param('storeId') storeId: string, @Query('productId') productId?: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    await this.own(req, storeId);
    return this.svc.listForStore(storeId, productId || undefined, pageOf(page, limit));
  }

  @Get('stats/:productId') @RequirePermission('digital.view')
  async stats(@Req() req: any, @Param('storeId') storeId: string, @Param('productId') productId: string) {
    await this.own(req, storeId);
    return this.svc.stats(storeId, productId);
  }

  @Post('check-in') @RequirePermission('digital.manage') @Throttle({ default: { limit: 120, ttl: 60_000 } })
  async checkIn(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: CheckInDto) {
    await this.own(req, storeId);
    return this.svc.checkIn(storeId, dto.code, String(req.user.userId ?? req.user.id ?? 'staff'));
  }

  @Post(':id/undo') @RequirePermission('digital.manage')
  async undo(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.own(req, storeId);
    return { success: await this.svc.undoCheckIn(storeId, id) };
  }
}
