/* eslint-disable prettier/prettier */
import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { memoryStorage } from 'multer';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { Actor, CustomInvoicesService, InvoiceInput } from './custom-invoices.service';
import { CustomInvoiceSchedulesService, ScheduleInput } from './custom-invoice-schedules.service';

const imageUpload = FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 3 * 1024 * 1024, files: 1 } });
const receiptUpload = FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } });

function sendPdf(res: Response, file: { buffer: Buffer; filename: string }, inline: boolean) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${file.filename.replace(/[^\w.-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(file.buffer);
}

/** Super Admin → Billing → Invoices: custom invoices for services beyond the plan. */
@ApiTags('Admin custom invoices')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('admin')
@Controller('api/admin/custom-invoices')
export class AdminCustomInvoicesController {
  constructor(private readonly svc: CustomInvoicesService, private readonly schedules: CustomInvoiceSchedulesService) {}

  private actor(req: any): Actor { return { id: String(req.user?.userId), name: req.user?.name ?? null }; }

  // settings
  @RequirePermission('billing.manage') @Get('settings') settings() { return this.svc.getSettings(); }
  @RequirePermission('billing.manage') @Put('settings') saveSettings(@Req() req: any, @Body() body: Record<string, any>) { return this.svc.saveSettings(String(req.user?.userId), body ?? {}); }
  @RequirePermission('billing.manage') @Post('settings/logo') @UseInterceptors(imageUpload)
  logo(@Req() req: any, @UploadedFile() file: Express.Multer.File) { return this.svc.saveImage(String(req.user?.userId), 'logo', file); }
  @RequirePermission('billing.manage') @Post('settings/qr') @UseInterceptors(imageUpload)
  qr(@Req() req: any, @UploadedFile() file: Express.Multer.File) { return this.svc.saveImage(String(req.user?.userId), 'qr', file); }

  // clients
  @RequirePermission('billing.manage', 'finance.view') @Get('clients') clients(@Query('q') q?: string) { return this.svc.listClients(q); }
  @RequirePermission('billing.manage') @Get('clients/stores') stores(@Query('q') q: string) { return this.svc.searchStores(q ?? ''); }
  @RequirePermission('billing.manage') @Post('clients') createClient(@Body() body: Record<string, any>) { return this.svc.createClient(body ?? {}); }
  @RequirePermission('billing.manage') @Put('clients/:id') updateClient(@Param('id') id: string, @Body() body: Record<string, any>) { return this.svc.updateClient(id, body ?? {}); }
  @RequirePermission('billing.manage') @Delete('clients/:id') archiveClient(@Param('id') id: string) { return this.svc.archiveClient(id); }
  @RequirePermission('billing.manage') @Get('clients/:id/tax') tax(@Param('id') id: string) { return this.svc.suggestTax(id); }

  // saved services
  @RequirePermission('billing.manage', 'finance.view') @Get('items') items() { return this.svc.listItems(); }
  @RequirePermission('billing.manage') @Post('items') createItem(@Body() body: Record<string, any>) { return this.svc.createItem(body ?? {}); }
  @RequirePermission('billing.manage') @Put('items/:id') updateItem(@Param('id') id: string, @Body() body: Record<string, any>) { return this.svc.updateItem(id, body ?? {}); }
  @RequirePermission('billing.manage') @Delete('items/:id') archiveItem(@Param('id') id: string) { return this.svc.archiveItem(id); }

  // recurring schedules
  @RequirePermission('billing.manage', 'finance.view') @Get('schedules') listSchedules() { return this.schedules.list(); }
  @RequirePermission('billing.manage') @Post('schedules') createSchedule(@Req() req: any, @Body() body: ScheduleInput) { return this.schedules.create(body ?? {}, this.actor(req)); }
  @RequirePermission('billing.manage', 'finance.view') @Get('schedules/:id') getSchedule(@Param('id') id: string) { return this.schedules.get(id); }
  @RequirePermission('billing.manage') @Put('schedules/:id') updateSchedule(@Param('id') id: string, @Body() body: ScheduleInput) { return this.schedules.update(id, body ?? {}); }
  @RequirePermission('billing.manage') @Post('schedules/:id/pause') pause(@Param('id') id: string) { return this.schedules.pause(id); }
  @RequirePermission('billing.manage') @Post('schedules/:id/resume') resume(@Param('id') id: string) { return this.schedules.resume(id); }
  @RequirePermission('billing.manage') @Post('schedules/:id/end') end(@Param('id') id: string) { return this.schedules.end(id); }
  @RequirePermission('billing.manage') @Post('schedules/:id/run-now') runNow(@Param('id') id: string) { return this.schedules.runNow(id); }

  // invoices
  @RequirePermission('billing.manage', 'finance.view') @Get('stats') stats() { return this.svc.stats(); }
  @RequirePermission('billing.manage') @Post('preview') preview(@Body() body: InvoiceInput) { return this.svc.preview(body ?? {}); }
  @RequirePermission('billing.manage', 'finance.view') @Get()
  list(@Query('status') status?: string, @Query('q') q?: string, @Query('clientId') clientId?: string, @Query('page') page?: string) {
    return this.svc.list({ status, q, clientId, page: Number(page) || 1 });
  }
  @RequirePermission('billing.manage') @Post() create(@Req() req: any, @Body() body: InvoiceInput) { return this.svc.create(body ?? {}, this.actor(req)); }
  @RequirePermission('billing.manage', 'finance.view') @Get(':id') get(@Param('id') id: string) { return this.svc.get(id); }
  @RequirePermission('billing.manage') @Put(':id') update(@Req() req: any, @Param('id') id: string, @Body() body: InvoiceInput) { return this.svc.update(id, body ?? {}, this.actor(req)); }
  @RequirePermission('billing.manage') @Delete(':id') remove(@Param('id') id: string) { return this.svc.remove(id); }
  @RequirePermission('billing.manage', 'finance.view') @Get(':id/pdf')
  async pdf(@Param('id') id: string, @Res() res: Response) { sendPdf(res, await this.svc.adminPdf(id), true); }
  @RequirePermission('billing.manage') @Post(':id/finalize') finalize(@Req() req: any, @Param('id') id: string) { return this.svc.finalize(id, this.actor(req)); }
  @RequirePermission('billing.manage') @Throttle({ default: { limit: 20, ttl: 60_000 } }) @Post(':id/send')
  send(@Req() req: any, @Param('id') id: string, @Body() body: { message?: string }) { return this.svc.send(id, this.actor(req), body ?? {}); }
  @RequirePermission('billing.manage') @Post(':id/duplicate') duplicate(@Req() req: any, @Param('id') id: string) { return this.svc.duplicate(id, this.actor(req)); }
  @RequirePermission('billing.manage') @Post(':id/void') void(@Req() req: any, @Param('id') id: string, @Body() body: { reason?: string }) { return this.svc.void(id, this.actor(req), body?.reason); }
  @RequirePermission('billing.manage') @Post(':id/uncollectible') uncollectible(@Req() req: any, @Param('id') id: string) { return this.svc.markUncollectible(id, this.actor(req)); }
  @RequirePermission('billing.manage') @Post(':id/mark-paid')
  markPaid(@Req() req: any, @Param('id') id: string, @Body() body: { method?: string; reference?: string; paidAt?: string; note?: string }) { return this.svc.markPaid(id, this.actor(req), body ?? {}); }
  @RequirePermission('billing.manage') @Get(':id/bank-payment/receipt') receipt(@Param('id') id: string) { return this.svc.receiptLink(id); }
  @RequirePermission('billing.manage') @Post(':id/bank-payment/approve') approve(@Req() req: any, @Param('id') id: string) { return this.svc.approveBankPayment(id, this.actor(req)); }
  @RequirePermission('billing.manage') @Post(':id/bank-payment/reject')
  reject(@Req() req: any, @Param('id') id: string, @Body() body: { reason?: string }) { return this.svc.rejectBankPayment(id, this.actor(req), String(body?.reason ?? '')); }
}

/** The client's invoice page: opened from the secure link in the email (no login). */
@ApiTags('Public custom invoices')
@Controller('api/public/custom-invoices')
export class PublicCustomInvoicesController {
  constructor(private readonly svc: CustomInvoicesService) {}

  @Throttle({ default: { limit: 30, ttl: 60_000 } }) @Get(':token') view(@Param('token') token: string) { return this.svc.publicView(token); }

  @Throttle({ default: { limit: 10, ttl: 60_000 } }) @Get(':token/pdf')
  async pdf(@Param('token') token: string, @Res() res: Response) { sendPdf(res, await this.svc.publicPdf(token), false); }

  @Throttle({ default: { limit: 10, ttl: 60_000 } }) @Post(':token/card') card(@Param('token') token: string) { return this.svc.createCardPayment(token); }

  @Throttle({ default: { limit: 10, ttl: 60_000 } }) @Post(':token/card/confirm') confirm(@Param('token') token: string) { return this.svc.confirmCardPayment(token); }

  @Throttle({ default: { limit: 6, ttl: 60_000 } }) @Post(':token/bank-receipt') @UseInterceptors(receiptUpload)
  bankReceipt(@Param('token') token: string, @UploadedFile() file: Express.Multer.File, @Body() body: { transactionId?: string; amountPKR?: string; paidAt?: string }) {
    return this.svc.submitBankReceipt(token, file, body ?? {});
  }
}

/** Seller dashboard → Settings → Billing → Service invoices. */
@ApiTags('Custom invoices')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@Controller('api/custom-invoices')
export class SellerCustomInvoicesController {
  constructor(private readonly svc: CustomInvoicesService) {}

  @RequirePermission('settings.billing.view') @Get('store/:storeId')
  list(@Req() req: any, @Param('storeId') storeId: string) { return this.svc.listForStore(storeId, actingSellerId(req.user)); }
}
