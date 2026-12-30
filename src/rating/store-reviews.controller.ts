/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Param, Post, Put, Query, Req, UploadedFile, UseGuards, UseInterceptors, UsePipes, ValidationPipe } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AuditStoreWrites } from '../activity-log/audit-store-writes';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { StoreReviewsService } from './store-reviews.service';
import { SubmitLinkReviewDto } from './dto/store-review.dto';
import { PublicCache, PublicCacheInterceptor } from '../storefront/public-cache.interceptor';
import { PUBLIC_BROWSE_LIMIT } from '../storefront/public-throttle';

/** Seller side of the review link: the form settings, the common link, and a link for one order. */
@ApiTags('Store reviews (review link)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@RequirePermission('reviews.manage')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@AuditStoreWrites('review_form', 'customers')
@Controller('api/store-reviews')
export class StoreReviewsController {
  constructor(private readonly service: StoreReviewsService) {}

  @Get(':storeId/settings')
  settings(@Req() req: any, @Param('storeId') storeId: string) {
    return this.service.getSettings(storeId, actingSellerId(req.user));
  }

  @Put(':storeId/settings')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  save(@Req() req: any, @Param('storeId') storeId: string, @Body() body: unknown) {
    return this.service.saveSettings(storeId, actingSellerId(req.user), body);
  }

  /** Makes the page the common link opens (once). */
  @Post(':storeId/page')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  ensurePage(@Req() req: any, @Param('storeId') storeId: string) {
    return this.service.ensureReviewPage(storeId, actingSellerId(req.user));
  }

  /** Is there a Customer reviews section on the live site? */
  @Get(':storeId/site-check')
  siteCheck(@Req() req: any, @Param('storeId') storeId: string) {
    return this.service.siteCheck(storeId, actingSellerId(req.user));
  }

  /** A signed link for one order. */
  @Get(':storeId/order-link/:orderId')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  orderLink(@Req() req: any, @Param('storeId') storeId: string, @Param('orderId') orderId: string) {
    return this.service.orderLink(storeId, actingSellerId(req.user), orderId);
  }
}

/** Public (no login): the review-link form. Strictly rate limited; spam checks live in the service. */
@ApiTags('Store reviews (public)')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@Controller('api/public/store-reviews')
export class PublicStoreReviewsController {
  constructor(private readonly service: StoreReviewsService) {}

  /** The seller's form settings, the product list, and (with `?o=`) the products of one order. */
  @Get(':storeId/form')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  form(@Param('storeId') storeId: string, @Query('o') orderToken?: string, @Query('about') about?: string) {
    return this.service.publicForm(storeId, orderToken, about === '1');
  }

  /** The reviews a Customer reviews section shows (approved ones; the seller's own "Show on website" picks by default). */
  @Get(':storeId/list')
  @UseInterceptors(PublicCacheInterceptor)
  @Throttle(PUBLIC_BROWSE_LIMIT)
  @PublicCache(15)
  list(@Param('storeId') storeId: string, @Query() query: { mode?: string; kind?: string; minRating?: string; limit?: string }) {
    return this.service.publicList(storeId, query);
  }

  /** One photo for the review about to be sent. */
  @Post(':storeId/photo')
  @Throttle({ default: { limit: 8, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  photo(@Param('storeId') storeId: string, @UploadedFile() file: any, @Query('s') sectionId?: string) {
    return this.service.uploadPhoto(storeId, file, typeof sectionId === 'string' ? sectionId : undefined);
  }

  @Post(':storeId')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  submit(@Param('storeId') storeId: string, @Body() dto: SubmitLinkReviewDto) {
    return this.service.submit(storeId, dto);
  }
}
