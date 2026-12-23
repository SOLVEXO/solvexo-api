/* eslint-disable prettier/prettier */
import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { memoryStorage } from 'multer';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { PlanBankTransferService, SettingsInput } from './plan-bank-transfer.service';

const receiptUpload = FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } });

/** Pricing page (no sign-in): the fixed PKR plan prices, so Pakistan visitors see what they will actually pay. */
@ApiTags('Plan bank transfer')
@Controller('api/public/plan-bank-transfer')
export class PublicPlanBankTransferController {
  constructor(private readonly svc: PlanBankTransferService) {}

  @Get('prices')
  prices() { return this.svc.publicPrices(); }
}

/** Settings → Billing → Pay by bank transfer (Pakistan stores). */
@ApiTags('Plan bank transfer')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@Controller('api/plan-bank-transfer')
export class PlanBankTransferController {
  constructor(private readonly svc: PlanBankTransferService) {}

  @RequirePermission('settings.billing.view')
  @Get(':storeId')
  overview(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.sellerOverview(storeId, actingSellerId(req.user)); }

  @RequirePermission('settings.billing.manage')
  @Post(':storeId/requests')
  request(@Req() req: any, @Param('storeId') storeId: string, @Body() body: { platformPlanId?: string }) {
    return this.svc.requestPayment(storeId, actingSellerId(req.user), String(body?.platformPlanId ?? ''));
  }

  @RequirePermission('settings.billing.manage')
  @Delete(':storeId/requests/:paymentId')
  cancel(@Req() req: any, @Param('storeId') storeId: string, @Param('paymentId') paymentId: string) {
    return this.svc.cancelRequest(storeId, actingSellerId(req.user), paymentId);
  }

  @RequirePermission('settings.billing.manage')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':storeId/requests/:paymentId/receipt')
  @UseInterceptors(receiptUpload)
  receipt(@Req() req: any, @Param('storeId') storeId: string, @Param('paymentId') paymentId: string, @UploadedFile() file: Express.Multer.File, @Body() body: { transactionId?: string; amountPKR?: string; paidAt?: string }) {
    return this.svc.submitReceipt(storeId, actingSellerId(req.user), paymentId, file, body ?? {});
  }

  @RequirePermission('settings.billing.manage')
  @Post(':storeId/requests/:paymentId/retry')
  retry(@Req() req: any, @Param('storeId') storeId: string, @Param('paymentId') paymentId: string) {
    return this.svc.retryReceipt(storeId, actingSellerId(req.user), paymentId);
  }
}

/** Super Admin → Finance: bank details, PKR prices, and the queue of receipts to confirm. */
@ApiTags('Admin plan bank transfer')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('admin')
@Controller('api/admin/plan-bank-transfer')
export class AdminPlanBankTransferController {
  constructor(private readonly svc: PlanBankTransferService) {}

  private admin(req: any) { return { id: String(req.user?.userId), name: req.user?.name ?? null }; }

  @RequirePermission('billing.manage')
  @Get('settings')
  settings() { return this.svc.getSettings(); }

  @RequirePermission('billing.manage')
  @Put('settings')
  save(@Req() req: any, @Body() body: SettingsInput) { return this.svc.saveSettings(String(req.user?.userId), body ?? {}); }

  @RequirePermission('billing.manage')
  @Post('settings/qr')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 3 * 1024 * 1024, files: 1 } }))
  qr(@Req() req: any, @UploadedFile() file: Express.Multer.File) { return this.svc.saveQr(String(req.user?.userId), file); }

  @RequirePermission('billing.manage')
  @Get('payments')
  list(@Query('status') status?: string, @Query('page') page?: string) { return this.svc.list({ status, page: Number(page) || 1 }); }

  @RequirePermission('billing.manage')
  @Get('payments/:id/receipt')
  receipt(@Param('id') id: string) { return this.svc.receiptLink(id); }

  @RequirePermission('billing.manage')
  @Post('payments/:id/approve')
  approve(@Req() req: any, @Param('id') id: string) { return this.svc.approve(id, this.admin(req)); }

  @RequirePermission('billing.manage')
  @Post('payments/:id/reject')
  reject(@Req() req: any, @Param('id') id: string, @Body() body: { reason?: string }) { return this.svc.reject(id, this.admin(req), String(body?.reason ?? '')); }
}
