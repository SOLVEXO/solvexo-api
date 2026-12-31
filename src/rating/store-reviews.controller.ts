/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Header, Param, Post, Put, Query, Req, UploadedFile, UseGuards, UseInterceptors, UsePipes, ValidationPipe } from '@nestjs/common';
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
import { ReviewRequestsService } from './review-requests.service';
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
  constructor(private readonly service: StoreReviewsService, private readonly requests: ReviewRequestsService) {}

  /** Automatic requests: the seller's choices and which channels would deliver. */
  @Get(':storeId/auto')
  auto(@Req() req: any, @Param('storeId') storeId: string) {
    return this.requests.getAuto(storeId, actingSellerId(req.user));
  }

  /** Switching it on also makes the review page, so the link in the message opens. */
  @Put(':storeId/auto')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async saveAuto(@Req() req: any, @Param('storeId') storeId: string, @Body() body: any) {
    if (body?.enabled === true) await this.service.ensureReviewPage(storeId, actingSellerId(req.user));
    return this.requests.saveAuto(storeId, actingSellerId(req.user), body);
  }

  @Get(':storeId/requests')
  list(@Req() req: any, @Param('storeId') storeId: string, @Query('page') page?: string) {
    return this.requests.list(storeId, actingSellerId(req.user), Number(page));
  }

  /** "Send review request" on one order, now. */
  @Post(':storeId/requests/order/:orderId')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async sendNow(@Req() req: any, @Param('storeId') storeId: string, @Param('orderId') orderId: string) {
    await this.service.ensureReviewPage(storeId, actingSellerId(req.user));
    return this.requests.sendNow(storeId, actingSellerId(req.user), orderId);
  }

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

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const stopPage = (body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Review requests</title></head><body style="font-family:system-ui,sans-serif;max-width:420px;margin:60px auto;padding:0 20px;text-align:center;color:#222">${body}</body></html>`;

/** "Stop review requests" from an email. Opening the link only asks; the button does it (mail scanners open links). */
@ApiTags('Store reviews (public)')
@Controller('api/public/review-requests')
export class PublicReviewRequestsController {
  constructor(private readonly requests: ReviewRequestsService) {}

  @Get('stop/:token')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async confirm(@Param('token') token: string) {
    const info = await this.requests.stopInfo(token);
    if (!info) return stopPage('<p>This link is not valid any more.</p>');
    if (info.stopped) return stopPage(`<p>You will not get more review requests from ${esc(info.storeName)}.</p>`);
    return stopPage(`<h2>Stop review requests?</h2><p>${esc(info.storeName)} will not ask you for reviews again.</p><form method="post"><button style="padding:10px 22px;border:0;border-radius:8px;background:#222;color:#fff;cursor:pointer">Stop requests</button></form>`);
  }

  @Post('stop/:token')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async stop(@Param('token') token: string) {
    return stopPage((await this.requests.stop(token)) ? '<p>Done. You will not get more review requests from this store.</p>' : '<p>This link is not valid any more.</p>');
  }
}
