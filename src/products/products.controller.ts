import { assertPriceAllowed, staffCan } from '../common/staff-import-limits.util';
import { AuditStoreWrites } from '@/activity-log/audit-store-writes';
import { DigitalAccessService } from '../digital-access/digital-access.service';
import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Req,
  Res,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { PublicCache, PublicCacheInterceptor } from '@/storefront/public-cache.interceptor';
import { PUBLIC_BROWSE_LIMIT } from '@/storefront/public-throttle';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';

import { ProductsService } from './products.service';
import { ProductVariantsService } from '../product-variants/product-variants.service';
import { buildTemplatePayload, readUploadedCsv } from '../common/bulk-import/bulk-import.util';
import { buildXlsxTemplatePayload, readUploadedTable } from '../common/bulk-import/bulk-xlsx.util';
import { DIGITAL_IMPORT_COLUMNS } from './digital-bulk-import';
import { PRODUCT_IMPORT_COLUMNS, SIMPLE_PRODUCT_IMPORT_COLUMNS, PRODUCT_IMPORT_MAX_BYTES, PRODUCT_IMPORT_SYNC_MAX_ROWS } from './product-bulk-import';
import { ImportJobsService } from './import-jobs.service';
import { detectDelimiter, parseCsv } from '../analytics/utils/csv.util';
import { VARIANT_IMPORT_COLUMNS } from '../product-variants/variant-bulk-import';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { canViewProductCost, omitCostPrice, omitCostPriceFromVariants } from '../common/product-cost-visibility.util';
import { BillingAccessGuard } from '../platform-plans/guards/billing-access.guard';
import { RequireActiveBilling } from '../platform-plans/decorators/require-active-billing.decorator';

/** CSV by default; `?format=xlsx` sends the Excel version of the same columns. */
function sendExport(res: Response, name: string, format: string | undefined, file: string | Buffer) {
  const xlsx = format === 'xlsx';
  res.setHeader('Content-Type', xlsx ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="${name}.${xlsx ? 'xlsx' : 'csv'}"`);
  res.send(file);
}

@Controller('api/products')
export class productController {
  constructor(
    private readonly ProductsService: ProductsService,
    private readonly productVariantsService: ProductVariantsService,
    private readonly digitalAccess: DigitalAccessService,
    private readonly importJobs: ImportJobsService,
  ) {}

  @UseGuards(OptionalJwtAuthGuard)
  @Get('products-by-category')
  async getProductsByCategoryId(
    @Req() req: any,
    @Query('id') id?: string,
    @Query('page') pageQuery?: string,
    @Query('limit') limitQuery?: string,
    @Query('productType') productType?: string,
    @Query('educationLevel') educationLevel?: string,
    @Query('normalizedCustomLevel') normalizedCustomLevel?: string,
    @Query('minPrice') minPriceQuery?: string,
    @Query('maxPrice') maxPriceQuery?: string,
    @Query('minRating') minRatingQuery?: string,
    @Query('sortBy') sortByQuery?: string,
    @Query('storeId') storeId?: string,
  ) {
    const page = Math.max(1, parseInt(pageQuery as string) || 1);
    const limit = Math.min(
      50,
      Math.max(1, parseInt(limitQuery as string) || 10),
    );
    const parseNum = (v?: string): number | undefined => {
      if (v === undefined) return undefined;
      const n = parseFloat(v);
      return Number.isFinite(n) ? n : undefined;
    };
    const allowedSorts = [
      'newest',
      'price_asc',
      'price_desc',
      'rating',
      'popularity',
    ];
    const sortBy = allowedSorts.includes(sortByQuery as string)
      ? (sortByQuery as
          | 'newest'
          | 'price_asc'
          | 'price_desc'
          | 'rating'
          | 'popularity')
      : undefined;

    return this.ProductsService.getProductsByCategoryId(
      id,
      page,
      limit,
      req.user?.userId ?? null,
      productType,
      educationLevel,
      normalizedCustomLevel,
      parseNum(minPriceQuery),
      parseNum(maxPriceQuery),
      parseNum(minRatingQuery),
      sortBy,
      storeId,
    );
  }

  @Get('education/facets')
  async getEducationFacets() {
    return this.ProductsService.getEducationFacets();
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.create', 'products.edit')
  @Get('education/custom-level-suggestions')
  async getCustomLevelSuggestions(@Query('q') q: string = '') {
    return this.ProductsService.getCustomLevelSuggestions(q);
  }

  // The answer depends only on the product (and the `locale` / `storeId` in the URL), never on who asks, so it is cached like the
  // other public storefront reads: Redis for a few seconds and, for a plain public store, the CDN too (see PublicCacheInterceptor).
  // A signed-in caller (Authorization header) is never served from the cache.
  @UseGuards(OptionalJwtAuthGuard)
  @UseInterceptors(PublicCacheInterceptor)
  @Throttle(PUBLIC_BROWSE_LIMIT)
  @PublicCache(15)
  @Get('getProductById/:id')
  async getProductById(@Req() req: any, @Param('id') id: string, @Query('storeId') storeId?: string, @Query('locale') locale?: string) {
    return this.ProductsService.getProductById(id, req.user?.userId ?? null, storeId, locale);
  }

  @Get('getVariantById/:variantId')
  async getVariantById(@Param('variantId') variantId: string, @Query('storeId') storeId?: string) {
    return this.ProductsService.getVariantById(variantId, storeId);
  }

  // Public, pre-purchase preview of a digital product — watermarked/trimmed
  // derivative only, never the original file. Same guard as getProductById.
  @UseGuards(OptionalJwtAuthGuard)
  @Get('preview/:id')
  async getProductPreview(@Req() req: any, @Param('id') id: string, @Query('storeId') storeId?: string) {
    return this.ProductsService.getProductPreview(id, req.ip, storeId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard, BillingAccessGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.create')
  @RequireActiveBilling()
  @Post('add-physical-product')
  async addPhysicalProduct(@Req() req: any, @Body() body: any) {
    const sellerId = actingSellerId(req.user);
    return this.ProductsService.addPhysicalProduct(sellerId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard, BillingAccessGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.create')
  @RequireActiveBilling()
  @Post('add-digital-product')
  async addDigitalProduct(@Req() req: any, @Body() body: any) {
    const sellerId = actingSellerId(req.user);
    return this.ProductsService.addDigitalProduct(sellerId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.edit')
  @Get('store-quantity-offer/:storeId')
  async getStoreQuantityOffer(@Req() req: any, @Param('storeId') storeId: string) {
    return this.ProductsService.getStoreQuantityOffer(actingSellerId(req.user), storeId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.edit')
  @Put('store-quantity-offer/:storeId')
  async setStoreQuantityOffer(@Req() req: any, @Param('storeId') storeId: string, @Body() body: any) {
    return this.ProductsService.setStoreQuantityOffer(actingSellerId(req.user), storeId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.edit')
  @Put('digital-versions/:productId')
  async setDigitalVersions(@Req() req: any, @Param('productId') productId: string, @Body() body: any) {
    return this.ProductsService.setDigitalVersions(actingSellerId(req.user), productId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.edit')
  @Post('digital-file-version/:productId/:fileIndex')
  async publishDigitalFileVersion(@Req() req: any, @Param('productId') productId: string, @Param('fileIndex') fileIndex: string, @Body() body: any) {
    const idx = Number(fileIndex);
    if (!Number.isInteger(idx) || idx < 0) throw new BadRequestException('Invalid file index');
    const res: any = await this.ProductsService.publishDigitalFileVersion(actingSellerId(req.user), productId, idx, body);
    const d = res.data;
    void this.digitalAccess.notifyFileUpdated(d.storeId, productId, { productName: d.productName, fileName: d.name, version: d.version, changelog: d.changelog }).catch(() => undefined);
    return { success: true, data: { fileIndex: d.fileIndex, version: d.version, name: d.name } };
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.view')
  @Get('get-my-product/:productId')
  async getSellerProductById(
    @Req() req: any,
    @Param('productId') productId: string,
  ) {
    const result: any = await this.ProductsService.getSellerProductById(actingSellerId(req.user), productId);
    // Real "View products" vs "View cost" split — see products.view_cost's
    // doc comment (common/product-cost-visibility.util.ts).
    if (!canViewProductCost(req.user)) {
      result.data.variants = omitCostPriceFromVariants(result.data.variants);
      result.data.defaultVariant = result.data.defaultVariant ? omitCostPrice(result.data.defaultVariant) : null;
    }
    return result;
  }

  // ── Storefront promotion sections — public, no auth required ──────────────
  @UseGuards(OptionalJwtAuthGuard)
  @Get('store/:storeId/pinned')
  async getPinnedProducts(@Req() req: any, @Param('storeId') storeId: string) {
    return this.ProductsService.getPinnedProducts(storeId, req.user?.userId ?? null);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('store/:storeId/new-arrivals')
  async getNewArrivals(@Req() req: any, @Param('storeId') storeId: string, @Query('limit') limitQuery?: string) {
    const limit = Math.min(24, Math.max(1, parseInt(limitQuery as string) || 12));
    return this.ProductsService.getNewArrivals(storeId, limit, req.user?.userId ?? null);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('store/:storeId/best-sellers')
  async getBestSellers(@Req() req: any, @Param('storeId') storeId: string, @Query('limit') limitQuery?: string) {
    const limit = Math.min(24, Math.max(1, parseInt(limitQuery as string) || 12));
    return this.ProductsService.getBestSellers(storeId, limit, req.user?.userId ?? null);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('store/:storeId/trending')
  async getTrendingProducts(@Req() req: any, @Param('storeId') storeId: string, @Query('limit') limitQuery?: string) {
    const limit = Math.min(24, Math.max(1, parseInt(limitQuery as string) || 12));
    return this.ProductsService.getTrendingProducts(storeId, limit, req.user?.userId ?? null);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.view')
  @Get('store-products/:storeId')
  async getStoreProducts(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @Query() query: any,
  ) {
    const result: any = await this.ProductsService.getStoreProducts(actingSellerId(req.user), storeId, query);
    if (!canViewProductCost(req.user)) {
      result.data.products = result.data.products.map((p: any) => ({ ...p, variants: omitCostPriceFromVariants(p.variants) }));
    }
    return result;
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.view')
  @Get('store-products/:storeId/archive-impact')
  async archiveImpact(@Req() req: any, @Param('storeId') storeId: string, @Query('ids') ids: string) {
    return this.ProductsService.archiveImpact(actingSellerId(req.user), storeId, ids);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.export')
  @Get('store-products/:storeId/export')
  async exportProductsCsv(@Req() req: any, @Res() res: Response, @Param('storeId') storeId: string, @Query('format') format?: string) {
    const file = await this.ProductsService.exportProductsCsv(actingSellerId(req.user), storeId, { includeCost: canViewProductCost(req.user), format });
    sendExport(res, 'products', format, file);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.export')
  @Get('store-products/:storeId/digital-export')
  async exportDigitalProductsCsv(@Req() req: any, @Res() res: Response, @Param('storeId') storeId: string, @Query('format') format?: string) {
    const file = await this.ProductsService.exportDigitalProductsCsv(actingSellerId(req.user), storeId, format);
    sendExport(res, 'digital-products', format, file);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard, BillingAccessGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.create')
  @RequireActiveBilling()
  @AuditStoreWrites('product', 'products')
  @Post('store-products/:storeId/import')
  @UseInterceptors(
    FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: PRODUCT_IMPORT_MAX_BYTES } }),
  )
  async importProductsCsv(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @UploadedFile() file: Express.Multer.File,
    @Body('dryRun') dryRun?: string,
  ) {
    const sellerId = actingSellerId(req.user);
    const text = await readUploadedTable(file, PRODUCT_IMPORT_MAX_BYTES);
    // A real import of more than ~500 rows would outlast a web request: it runs as a background job the dialog polls.
    if (!(dryRun === 'true' || dryRun === '1')) {
      const rows = parseCsv(text, detectDelimiter(text)).length;
      if (rows > PRODUCT_IMPORT_SYNC_MAX_ROWS) {
        const job = await this.importJobs.createJob({ storeId, sellerId, createdBy: String(req.user?.userId || sellerId), csvText: text, fileName: file?.originalname, updateVariant: true, addVariant: true, canEditPrice: staffCan(req.user, 'products.edit_price') });
        return { success: true, message: `${rows} rows are being imported in the background`, data: { queued: true, jobId: job.data.jobId, total: rows } };
      }
    }
    return this.ProductsService.importProductsCsv(
      sellerId,
      storeId,
      text,
      async (s, productId, variantId, dto: any) => {
        assertPriceAllowed(staffCan(req.user, 'products.edit_price'), dto);
        return this.productVariantsService.updateVariant(s, productId, variantId, dto);
      },
      (s, productId, dto) => this.productVariantsService.addVariant(s, productId, dto),
      {
        dryRun: dryRun === 'true' || dryRun === '1',
        canEditCost: req.user?.role !== 'staff' || (Array.isArray(req.user?.permissions) && req.user.permissions.includes('products.edit_cost')),
      },
    );
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard, BillingAccessGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.create')
  @RequireActiveBilling()
  @Get('store-products/:storeId/digital-import-template-xlsx')
  getDigitalImportTemplateXlsx() {
    return buildXlsxTemplatePayload('digital-products-import-template.xlsx', DIGITAL_IMPORT_COLUMNS);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard, BillingAccessGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.create')
  @RequireActiveBilling()
  @Get('store-products/:storeId/digital-import-template')
  getDigitalImportTemplate() {
    return buildTemplatePayload('digital-products-import-template.csv', DIGITAL_IMPORT_COLUMNS);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard, BillingAccessGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.create')
  @RequireActiveBilling()
  @AuditStoreWrites('product', 'products')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('store-products/:storeId/digital-import')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }))
  async importDigitalProductsCsv(@Req() req: any, @Param('storeId') storeId: string, @UploadedFile() file: Express.Multer.File, @Body('dryRun') dryRun?: string) {
    return this.ProductsService.importDigitalProductsCsv(actingSellerId(req.user), storeId, await readUploadedTable(file), async (s, productId, variantId, dto: any) => {
      assertPriceAllowed(staffCan(req.user, 'products.edit_price'), dto);
      return this.productVariantsService.updateVariant(s, productId, variantId, dto);
    }, { dryRun: dryRun === 'true' || dryRun === '1', canEditPrice: staffCan(req.user, 'products.edit_price') });
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard, BillingAccessGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.create')
  @RequireActiveBilling()
  @Get('store-products/:storeId/import-template-xlsx')
  getProductsImportTemplateXlsx(@Query('simple') simple?: string) {
    const columns = simple === 'true' || simple === '1' ? SIMPLE_PRODUCT_IMPORT_COLUMNS : PRODUCT_IMPORT_COLUMNS;
    return buildXlsxTemplatePayload('products-import-template.xlsx', columns);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard, BillingAccessGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.create')
  @RequireActiveBilling()
  @Get('store-products/:storeId/import-template')
  getProductsImportTemplate(@Query('simple') simple?: string) {
    const columns = simple === 'true' || simple === '1' ? SIMPLE_PRODUCT_IMPORT_COLUMNS : PRODUCT_IMPORT_COLUMNS;
    return buildTemplatePayload('products-import-template.csv', columns);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard, BillingAccessGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.create')
  @RequireActiveBilling()
  @Get('store-products/:storeId/variants/import-template')
  getVariantsImportTemplate() {
    return buildTemplatePayload('variants-import-template.csv', VARIANT_IMPORT_COLUMNS);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard, BillingAccessGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.create')
  @RequireActiveBilling()
  @AuditStoreWrites('product_variant', 'products')
  @Post('store-products/:storeId/variants/import')
  @UseInterceptors(
    FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }),
  )
  async importVariantsCsv(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    const sellerId = actingSellerId(req.user);
    return this.productVariantsService.importVariantsCsv(sellerId, storeId, readUploadedCsv(file), staffCan(req.user, 'products.edit_price'));
  }

  // Gated the same as add-physical-product/add-digital-product — the
  // BillingAccessGuard's own decorator doc names "creating/editing products"
  // as its intended scope, but this route was missed when the guard was
  // first wired up (found while re-verifying the 'locked' enforcement).
  // Tier-2 real split of the Products edit/price fusion the Tier-1 audit
  // flagged as Partial: `products.edit` is the baseline for a staff caller;
  // touching `price`/`compareAtPrice` (only ever applied here for a
  // digital/educational product's default variant — see
  // ProductsService.editProduct's own doc comment) additionally requires
  // `products.edit_price`, same imperative-check shape as
  // `product-variants.controller.ts`'s real physical-variant split.
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard, BillingAccessGuard)
  @Roles('seller', 'admin', 'staff')
  @RequirePermission('products.edit')
  @RequireActiveBilling()
  @Post('edit-product')
  async editProduct(@Req() req: any, @Body() body: any) {
    if (req.user.role === 'staff' && (body?.price !== undefined || body?.compareAtPrice !== undefined)) {
      const permissions: string[] = Array.isArray(req.user.permissions) ? req.user.permissions : [];
      if (!permissions.includes('products.edit_price')) {
        throw new ForbiddenException("Your staff account doesn't have permission to edit product prices.");
      }
    }
    return this.ProductsService.editProduct(actingSellerId(req.user), body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.delete')
  @Delete('delete-product/:productId')
  async deleteProduct(@Req() req: any, @Param('productId') productId: string) {
    return this.ProductsService.deleteProduct(actingSellerId(req.user), productId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard, BillingAccessGuard)
  @Roles('seller', 'staff')
  @RequirePermission('products.create')
  @RequireActiveBilling()
  @Post('duplicate-product/:productId')
  async duplicateProduct(@Req() req: any, @Param('productId') productId: string) {
    const sellerId = actingSellerId(req.user);
    return this.ProductsService.duplicateProduct(sellerId, productId);
  }
}
