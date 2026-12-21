/* eslint-disable prettier/prettier */
import { Body, Controller, Get, NotFoundException, Param, Post, Put, Query, Req, Res, UseGuards, UsePipes, ValidationPipe } from '@nestjs/common';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsNotEmpty, IsString, MaxLength } from 'class-validator';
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

class HoldSeatsDto { @IsArray() @ArrayMaxSize(20) seats: string[] }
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

  /** The buyer's own tickets as a printable PDF (all of them, or one with ?ticketId=). Cancelled / refunded tickets are left out. */
  /** Replaces the buyer's held seats for an event with exactly these (15 minutes). */
  @Put('seats/:productId') @Throttle({ default: { limit: 30, ttl: 60_000 } })
  holdSeats(@Req() req: any, @Param('productId') productId: string, @Query('storeId') storeId: string, @Body() body: HoldSeatsDto) {
    return this.svc.holdSeats(resolveBuyerStoreScope(req.user.storeId, storeId), String(productId), String(req.user.userId), body?.seats);
  }

  @Get('pdf') @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async pdf(@Req() req: any, @Res() res: Response, @Query('storeId') storeId: string, @Query('ticketId') ticketId?: string) {
    const buffer = await this.svc.pdfForBuyer(resolveBuyerStoreScope(req.user.storeId, storeId), req.user.userId, typeof ticketId === 'string' && ticketId ? ticketId : undefined);
    if (!buffer) throw new NotFoundException('No valid tickets to print');
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="tickets.pdf"', 'Content-Length': buffer.length, 'Cache-Control': 'private, no-store' });
    res.end(buffer);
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

/** The seat map of an event (anyone may look; a signed-in buyer also sees the seats they are holding). */
@ApiTags('Tickets (public)')
@Controller('api/public/tickets')
export class PublicTicketSeatsController {
  constructor(private readonly svc: TicketsService) {}

  @Get(':storeId/:productId/seats') @UseGuards(OptionalJwtAuthGuard) @Throttle({ default: { limit: 120, ttl: 60_000 } })
  async seats(@Req() req: any, @Param('storeId') storeId: string, @Param('productId') productId: string) {
    const map = await this.svc.seatMap(String(storeId), String(productId), req.user?.userId ? String(req.user.userId) : null);
    if (!map) throw new NotFoundException('This event has no seat map');
    return map;
  }
}
