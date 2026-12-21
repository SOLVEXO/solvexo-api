/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Param, Patch, Post, Query, Req, Res, UseGuards, UsePipes, ValidationPipe } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import type { Response } from 'express';
import { Readable } from 'stream';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { resolveBuyerStoreScope } from '../common/store-scope.util';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { DatabaseService } from '../database/databaseservice';
import { DigitalAccessService } from './digital-access.service';
import { pageOf } from '../common/paging';
import { DigitalDeliveryService } from './digital-delivery.service';
import { MembershipsService } from '../memberships/memberships.service';

class DownloadTokenDto {
  @IsString() @IsNotEmpty() productId: string;
  @Type(() => Number) @IsInt() @Min(0) @Max(1000) fileIndex: number;
  @IsOptional() @IsString() storeId?: string;
}

class RecoverDto {
  @IsString() @IsNotEmpty() storeId: string;
  @IsString() @IsNotEmpty() orderRef: string;
  @IsString() @IsNotEmpty() email: string;
}

class RecoveredTokenDto {
  @IsString() @IsNotEmpty() productId: string;
  @Type(() => Number) @IsInt() @Min(0) @Max(1000) fileIndex: number;
}

const ctxOf = (req: any) => ({ ip: String(req.ip ?? ''), userAgent: String(req.headers?.['user-agent'] ?? '') });

/** Buyer side: library + single-use download tokens. */
@ApiTags('Digital access (buyer)')
@Controller('api/digital')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
export class DigitalBuyerController {
  constructor(private readonly access: DigitalAccessService, private readonly delivery: DigitalDeliveryService) {}

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Get('library')
  library(@Req() req: any, @Query('storeId') storeIdQuery: string) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, storeIdQuery);
    return this.access.library(storeId, req.user.userId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('download-token')
  token(@Req() req: any, @Body() dto: DownloadTokenDto) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, dto.storeId);
    return this.delivery.mintToken(storeId, req.user.userId, dto.productId, dto.fileIndex, ctxOf(req));
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Post('stream-token')
  streamToken(@Req() req: any, @Body() dto: DownloadTokenDto) {
    const storeId = resolveBuyerStoreScope(req.user.storeId, dto.storeId);
    return this.delivery.mintStream(storeId, req.user.userId, dto.productId, dto.fileIndex, ctxOf(req));
  }

  /** Public on purpose (a <video>/<audio> tag cannot send a bearer token): the signed token is the capability and access is re-checked on every request. */
  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  @Get('stream/:token')
  async stream(@Req() req: any, @Res() res: Response, @Param('token') token: string) {
    const { res: upstream, mimeType } = await this.delivery.openStream(token, req.headers?.range);
    res.status(upstream.status);
    for (const h of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'private, no-store');
    const body = Readable.fromWeb(upstream.body as any);
    req.on('close', () => body.destroy());
    body.on('error', () => res.end());
    body.pipe(res);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('recover')
  recover(@Req() req: any, @Body() dto: RecoverDto) {
    return this.delivery.recoverGuest(dto.storeId, dto.orderRef, dto.email, ctxOf(req));
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('recovered/:rt/library')
  async recoveredLibrary(@Param('rt') rt: string) {
    const { storeId, customerId } = await this.delivery.resolveRecovery(rt);
    return this.access.library(storeId, customerId);
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('recovered/:rt/download-token')
  async recoveredToken(@Req() req: any, @Param('rt') rt: string, @Body() dto: RecoveredTokenDto) {
    const { storeId, customerId } = await this.delivery.resolveRecovery(rt);
    return this.delivery.mintToken(storeId, customerId, dto.productId, dto.fileIndex, ctxOf(req));
  }

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Post('recovered/:rt/stream-token')
  async recoveredStream(@Req() req: any, @Param('rt') rt: string, @Body() dto: RecoveredTokenDto) {
    const { storeId, customerId } = await this.delivery.resolveRecovery(rt);
    return this.delivery.mintStream(storeId, customerId, dto.productId, dto.fileIndex, ctxOf(req));
  }

  // Token-only (browser download link): single use, 5 min.
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get('download/:token')
  async download(@Req() req: any, @Res() res: Response, @Param('token') token: string) {
    const { buffer, fileName, mimeType } = await this.delivery.redeem(token, ctxOf(req));
    res.set({
      'Content-Type': mimeType,
      'Content-Disposition': `attachment; filename="${fileName.replace(/[^\w.\- ]/g, '_')}"`,
      'Content-Length': buffer.length,
      'Cache-Control': 'private, no-store',
    });
    res.end(buffer);
  }
}

/** Seller side. Permissions: digital.view / digital.manage. */
@ApiTags('Digital access (seller)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@Controller('api/digital/:storeId')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
export class DigitalSellerController {
  constructor(private readonly access: DigitalAccessService, private readonly db: DatabaseService, private readonly memberships: MembershipsService) {}

  private async own(req: any, storeId: string) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel as any, storeId, actingSellerId(req.user));
  }

  @Get('overview')
  @RequirePermission('digital.view')
  async overview(@Req() req: any, @Param('storeId') storeId: string) {
    await this.own(req, storeId);
    const [digital, members] = await Promise.all([this.access.stats(storeId), this.memberships.stats(storeId)]);
    return { ...digital, memberships: members, needsAttention: { pastDue: members.counts.past_due, awaitingPayment: members.awaitingPayment, flaggedAccess: digital.flaggedAccess } };
  }

  @Get('settings')
  @RequirePermission('digital.view')
  async settings(@Req() req: any, @Param('storeId') storeId: string) {
    await this.own(req, storeId);
    return this.access.getSettings(storeId);
  }

  @Patch('settings')
  @RequirePermission('digital.manage')
  async updateSettings(@Req() req: any, @Param('storeId') storeId: string, @Body() body: any) {
    await this.own(req, storeId);
    return this.access.updateSettings(storeId, body);
  }

  @Get('reports')
  @RequirePermission('digital.view')
  async reports(@Req() req: any, @Param('storeId') storeId: string) {
    await this.own(req, storeId);
    return this.access.reports(storeId);
  }

  @Get('orders/:orderId/access')
  @RequirePermission('digital.view')
  async forOrder(@Req() req: any, @Param('storeId') storeId: string, @Param('orderId') orderId: string) {
    await this.own(req, storeId);
    return this.access.listForOrder(storeId, orderId);
  }

  @Get('delivery-log')
  @RequirePermission('digital.view')
  async log(@Req() req: any, @Param('storeId') storeId: string, @Query('page') page?: string, @Query('limit') limit?: string, @Query('customerId') customerId?: string, @Query('outcome') outcome?: string) {
    await this.own(req, storeId);
    return this.access.deliveryLog(storeId, pageOf(page, limit), { customerId, outcome });
  }

  @Post('access/:id/revoke')
  @RequirePermission('digital.manage')
  async revoke(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.own(req, storeId);
    return this.access.sellerRevoke(storeId, id, req.user.userId ?? req.user.staffId ?? 'seller');
  }

  @Post('access/:id/reset-limit')
  @RequirePermission('digital.manage')
  async reset(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.own(req, storeId);
    return this.access.sellerResetLimit(storeId, id, req.user.userId ?? req.user.staffId ?? 'seller');
  }

  @Post('tickets/:ticketId/resend')
  @RequirePermission('digital.manage')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async resendTicketMail(@Req() req: any, @Param('storeId') storeId: string, @Param('ticketId') ticketId: string) {
    await this.own(req, storeId);
    return this.access.resendTickets(storeId, ticketId);
  }

  @Post('access/:id/resend')
  @RequirePermission('digital.manage')
  async resend(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.own(req, storeId);
    return this.access.sellerResend(storeId, id, req.user.userId ?? req.user.staffId ?? 'seller');
  }
}
