import {
  Controller,
  Post,
  Put,
  Patch,
  Delete,
  Get,
  Body,
  Param,
  Req,
  Query,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RatingService } from './rating.service';
import { AddReviewDto } from './dto/add-review.dto';
import { EditReviewDto } from './dto/edit-review.dto';
import { SellerReplyDto } from './dto/seller-reply.dto';
import { SetReviewVisibilityDto } from './dto/store-review.dto';
import { resolveBuyerStoreScope } from '../common/store-scope.util';

import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
@Controller('api/rating')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
export class RatingController {
  constructor(private readonly ratingService: RatingService) {}

  // ═══════════════════════════════════════════════════════════════════════════
  // BUYER — write their own review
  // ═══════════════════════════════════════════════════════════════════════════

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('add-review')
  async addReview(@Req() req: any, @Body() body: AddReviewDto) {
    const { userId } = req.user;
    const storeId = resolveBuyerStoreScope(req.user.storeId, (body as any).storeId);
    return this.ratingService.addReview(userId, body, storeId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Get('my-reviews')
  async getMyReviews(@Req() req: any, @Query() query: any) {
    const { userId } = req.user;
    const storeId = resolveBuyerStoreScope(req.user.storeId, query.storeId);
    return this.ratingService.getMyReviews(userId, query, storeId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Patch(':reviewId')
  async editReview(
    @Req() req: any,
    @Param('reviewId') reviewId: string,
    @Body() body: EditReviewDto,
  ) {
    const { userId } = req.user;
    const storeId = resolveBuyerStoreScope(req.user.storeId, (body as any).storeId);
    return this.ratingService.editReview(userId, reviewId, body, storeId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Delete(':reviewId')
  async deleteReview(@Req() req: any, @Param('reviewId') reviewId: string, @Query('storeId') storeIdQuery: string) {
    const { userId } = req.user;
    const storeId = resolveBuyerStoreScope(req.user.storeId, storeIdQuery);
    return this.ratingService.deleteReview(userId, reviewId, storeId);
  }

  // Any logged-in buyer can vote — toggles on/off, not role-restricted to 'user'
  // since a seller/admin browsing as a customer should be able to vote too.
  @UseGuards(JwtAuthGuard)
  @Post(':reviewId/helpful')
  async toggleHelpful(@Req() req: any, @Param('reviewId') reviewId: string) {
    const { userId } = req.user;
    return this.ratingService.toggleHelpful(userId, reviewId);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PUBLIC / BUYER-FACING — read reviews for a product
  // ═══════════════════════════════════════════════════════════════════════════

  @UseGuards(OptionalJwtAuthGuard)
  @Get('product/:productId')
  async getProductReviews(
    @Req() req: any,
    @Param('productId') productId: string,
    @Query() query: any,
  ) {
    const viewerId = req.user?.userId ?? null;
    return this.ratingService.getProductReviews(productId, query, viewerId);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SELLER / ADMIN — manage reviews on their store
  // ═══════════════════════════════════════════════════════════════════════════

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'admin', 'staff')
  @RequirePermission('customers.view', 'reviews.manage')
  @Get('store-reviews/:storeId')
  async getStoreReviews(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @Query() query: any,
  ) {
    const { role } = req.user;
    const sellerId = actingSellerId(req.user);
    return this.ratingService.getStoreReviews(sellerId, role, storeId, query);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'admin', 'staff')
  @RequirePermission('reviews.manage')
  @Post('reply/:reviewId')
  async replyToReview(
    @Req() req: any,
    @Param('reviewId') reviewId: string,
    @Body() body: SellerReplyDto,
  ) {
    const { role } = req.user;
    const sellerId = actingSellerId(req.user);
    return this.ratingService.replyToReview(sellerId, role, reviewId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'admin', 'staff')
  @RequirePermission('reviews.manage')
  @Put('edit-reply/:reviewId')
  async editReply(
    @Req() req: any,
    @Param('reviewId') reviewId: string,
    @Body() body: SellerReplyDto,
  ) {
    const { role } = req.user;
    const sellerId = actingSellerId(req.user);
    return this.ratingService.editReply(sellerId, role, reviewId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'admin', 'staff')
  @RequirePermission('reviews.manage')
  @Patch('moderate/:reviewId/approve')
  async approveReview(@Req() req: any, @Param('reviewId') reviewId: string) {
    const { role } = req.user;
    const sellerId = actingSellerId(req.user);
    return this.ratingService.approveReview(sellerId, role, reviewId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'admin', 'staff')
  @RequirePermission('reviews.manage')
  @Patch('moderate/:reviewId/reject')
  async rejectReview(@Req() req: any, @Param('reviewId') reviewId: string) {
    const { role } = req.user;
    const sellerId = actingSellerId(req.user);
    return this.ratingService.rejectReview(sellerId, role, reviewId);
  }

  /** Show (or hide) one review in the site's "Customer reviews" section. */
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'admin', 'staff')
  @RequirePermission('reviews.manage')
  @Patch('show-on-site/:reviewId')
  async setShowOnSite(@Req() req: any, @Param('reviewId') reviewId: string, @Body() body: SetReviewVisibilityDto) {
    const { role } = req.user;
    const sellerId = actingSellerId(req.user);
    return this.ratingService.setShowOnSite(sellerId, role, reviewId, body.showOnSite);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'admin', 'staff')
  @RequirePermission('reviews.manage')
  @Post('flag/:reviewId')
  async flagReview(@Req() req: any, @Param('reviewId') reviewId: string) {
    const { role } = req.user;
    const sellerId = actingSellerId(req.user);
    return this.ratingService.flagReview(sellerId, role, reviewId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'admin', 'staff')
  @RequirePermission('reviews.manage')
  @Patch('unflag/:reviewId')
  async unflagReview(@Req() req: any, @Param('reviewId') reviewId: string) {
    const { role } = req.user;
    const sellerId = actingSellerId(req.user);
    return this.ratingService.unflagReview(sellerId, role, reviewId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles('seller', 'admin', 'staff')
  @RequirePermission('reviews.manage')
  @Delete('admin/:reviewId')
  async moderateDeleteReview(
    @Req() req: any,
    @Param('reviewId') reviewId: string,
  ) {
    const { role } = req.user;
    const sellerId = actingSellerId(req.user);
    return this.ratingService.moderateDeleteReview(sellerId, role, reviewId);
  }
}
