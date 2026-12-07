/* eslint-disable prettier/prettier */
import { Body, Controller, Delete, Get, Headers, Param, Post, Query, Req, UseGuards, UsePipes, ValidationPipe } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { resolveBuyerStoreScope } from '../common/store-scope.util';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { DatabaseService } from '../database/databaseservice';
import { EntitlementsService } from '../platform-plans/entitlements.service';
import { pageOf } from '../common/paging';
import { LicensesService } from './licenses.service';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { UploadedFile, UseInterceptors } from '@nestjs/common';
import { readUploadedCsv, buildTemplatePayload } from '../common/bulk-import/bulk-import.util';
import { importKeyStockCsv, KEYS_IMPORT_COLUMNS } from '../products/digital-keys-import';

class ValidateDto {
  @IsString() @IsNotEmpty() @MaxLength(60) key: string;
  @IsOptional() @IsString() @MaxLength(200) deviceId?: string;
  @IsOptional() @IsBoolean() activate?: boolean;
}
class DeactivateDto {
  @IsString() @IsNotEmpty() @MaxLength(60) key: string;
  @IsString() @IsNotEmpty() @MaxLength(200) deviceId: string;
}
const ctxOf = (req: any) => ({ ip: String(req.ip ?? '') });

/** Public, called by the seller's software with the store API token in `x-license-token`. */
@ApiTags('License (public API)')
@Controller('api/license')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
export class LicenseApiController {
  constructor(private readonly svc: LicensesService) {}

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Post('validate')
  validate(@Req() req: any, @Headers('x-license-token') token: string, @Body() dto: ValidateDto) {
    return this.svc.validate(token, dto, ctxOf(req));
  }

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Post('deactivate')
  deactivate(@Req() req: any, @Headers('x-license-token') token: string, @Body() dto: DeactivateDto) {
    return this.svc.deactivate(token, dto, ctxOf(req));
  }
}

@ApiTags('Licenses (buyer)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('user')
@Controller('api/licenses/me')
export class BuyerLicensesController {
  constructor(private readonly svc: LicensesService) {}

  @Get()
  list(@Req() req: any, @Query('storeId') storeId: string) {
    return this.svc.listMine(resolveBuyerStoreScope(req.user.storeId, storeId), req.user.userId);
  }
}

/** Seller. Permission: licenses.manage. */
@ApiTags('Licenses (seller)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@Controller('api/licenses/store/:storeId')
export class SellerLicensesController {
  constructor(private readonly svc: LicensesService, private readonly db: DatabaseService, private readonly entitlements: EntitlementsService) {}
  private own = (req: any, storeId: string) => verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel as any, storeId, actingSellerId(req.user));

  @Get() @RequirePermission('licenses.manage')
  async list(@Req() req: any, @Param('storeId') storeId: string, @Query('page') page?: string, @Query('limit') limit?: string, @Query('status') status?: string) { await this.own(req, storeId); return this.svc.listForStore(storeId, pageOf(page, limit), status); }

  @Post('api-token') @RequirePermission('licenses.manage')
  async token(@Req() req: any, @Param('storeId') storeId: string) { await this.own(req, storeId); await this.entitlements.assertFeatureAllowed(storeId, 'digitalLicensesAllowed', 'License keys'); return this.svc.newApiToken(storeId); }

  // Pre-loaded keys (game keys, voucher codes, serials): sold one per order, never twice.
  @Get('stock-import/template') @RequirePermission('licenses.manage')
  async keysTemplate(@Req() req: any, @Param('storeId') storeId: string) { await this.own(req, storeId); return buildTemplatePayload('key-stock-import-template.csv', KEYS_IMPORT_COLUMNS as any); }

  /** Bulk key upload (CSV: Product, Key). Responses never contain keys: counts and product names only. */
  @Post('stock-import') @RequirePermission('licenses.manage') @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }))
  async keysImport(@Req() req: any, @Param('storeId') storeId: string, @UploadedFile() file: Express.Multer.File, @Body('dryRun') dryRun?: string) {
    const sellerId = actingSellerId(req.user);
    await this.own(req, storeId);
    const { storeModel, productModel } = this.db.repositories as any;
    return importKeyStockCsv(
      { repos: { storeModel, productModel }, addStock: (s, p, keys) => this.svc.addStock(s, p, keys), assertFeature: (s, f, l) => this.entitlements.assertFeatureAllowed(s, f as any, l) },
      sellerId, storeId, readUploadedCsv(file), { dryRun: dryRun === 'true' || dryRun === '1' },
    );
  }

  @Get('stock/:productId') @RequirePermission('licenses.manage')
  async stockStats(@Req() req: any, @Param('storeId') storeId: string, @Param('productId') productId: string) { await this.own(req, storeId); return this.svc.stockStats(storeId, productId); }

  @Get('stock/:productId/keys') @RequirePermission('licenses.manage')
  async stockList(@Req() req: any, @Param('storeId') storeId: string, @Param('productId') productId: string, @Query('page') page?: string, @Query('limit') limit?: string, @Query('status') status?: string) { await this.own(req, storeId); return this.svc.listStock(storeId, productId, pageOf(page, limit), status); }

  @Post('stock/:productId') @RequirePermission('licenses.manage') @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async stockAdd(@Req() req: any, @Param('storeId') storeId: string, @Param('productId') productId: string, @Body() body: { keys?: unknown }) { await this.own(req, storeId); await this.entitlements.assertFeatureAllowed(storeId, 'digitalLicensesAllowed', 'Key stock'); return this.svc.addStock(storeId, productId, body?.keys); }

  @Delete('stock/:productId/keys/:keyId') @RequirePermission('licenses.manage')
  async stockRemove(@Req() req: any, @Param('storeId') storeId: string, @Param('productId') productId: string, @Param('keyId') keyId: string) { await this.own(req, storeId); return this.svc.removeStockKey(storeId, productId, keyId); }

  @Post(':id/revoke') @RequirePermission('licenses.manage')
  async revoke(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) { await this.own(req, storeId); return this.svc.sellerRevoke(storeId, id); }

  @Post(':id/reset-activations') @RequirePermission('licenses.manage')
  async reset(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) { await this.own(req, storeId); return this.svc.sellerResetActivations(storeId, id); }
}
