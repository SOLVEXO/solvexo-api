/* eslint-disable prettier/prettier */
import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  Body,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ImportJobsService } from './import-jobs.service';
import { readUploadedCsv } from '../common/bulk-import/bulk-import.util';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { BillingAccessGuard } from '../platform-plans/guards/billing-access.guard';
import { RequireActiveBilling } from '../platform-plans/decorators/require-active-billing.decorator';
import { PRODUCT_IMPORT_MAX_BYTES } from './product-bulk-import';
import { staffCan } from '../common/staff-import-limits.util';

/**
 * Background product imports for the Visual Bulk Editor. Same guards/permission
 * as the synchronous CSV import (`products.create` + active billing), but the
 * work runs on a BullMQ worker and the editor polls for progress.
 */
@Controller('api/products/store-products/:storeId/import-jobs')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard, BillingAccessGuard)
@Roles('seller', 'staff')
@RequirePermission('products.create')
@RequireActiveBilling()
export class ImportJobsController {
  constructor(private readonly importJobs: ImportJobsService) {}

  /** Start a background import. Returns immediately with a jobId. */
  @Post()
  @UseInterceptors(
    FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: PRODUCT_IMPORT_MAX_BYTES } }),
  )
  async create(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @UploadedFile() file: Express.Multer.File,
    @Body('idempotencyKey') idempotencyKey?: string,
    @Body('updateVariant') updateVariant?: string,
    @Body('addVariant') addVariant?: string,
  ) {
    const sellerId = actingSellerId(req.user);
    return this.importJobs.createJob({
      storeId,
      sellerId,
      createdBy: String(req.user?.userId || sellerId),
      csvText: readUploadedCsv(file, PRODUCT_IMPORT_MAX_BYTES),
      fileName: file?.originalname,
      idempotencyKey: idempotencyKey || null,
      updateVariant: updateVariant === 'true' || updateVariant === '1',
      addVariant: addVariant === 'true' || addVariant === '1',
      canEditPrice: staffCan(req.user, 'products.edit_price'),
    });
  }

  /** Poll one job's progress / result. */
  @Get(':jobId')
  async getOne(@Req() req: any, @Param('storeId') storeId: string, @Param('jobId') jobId: string) {
    return this.importJobs.getJob(storeId, actingSellerId(req.user), jobId);
  }

  /** Recent imports for this store (history). */
  @Get()
  async list(@Req() req: any, @Param('storeId') storeId: string, @Query('limit') limit?: string) {
    return this.importJobs.listJobs(storeId, actingSellerId(req.user), limit);
  }

  /** Re-run a failed (or finished) job — the CSV is still on the row. */
  @Post(':jobId/retry')
  async retry(@Req() req: any, @Param('storeId') storeId: string, @Param('jobId') jobId: string) {
    return this.importJobs.retryJob(storeId, actingSellerId(req.user), jobId);
  }
}