/* eslint-disable prettier/prettier */
import { Controller, Get, Param, Query, Req, UseGuards, UseInterceptors, BadRequestException, NotFoundException } from '@nestjs/common';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '@/auth/guards/jwt-auth.guard';
import { RolesGuard } from '@/auth/guards/roles.guard';
import { PermissionsGuard } from '@/auth/guards/permissions.guard';
import { Roles } from '@/auth/decorators/roles.decorator';
import { RequirePermission } from '@/auth/decorators/require-permission.decorator';
import { DatabaseService } from '@/database/databaseservice';
import { verifyStoreOwnershipStrict } from '@/common/store-ownership.util';
import { actingSellerId } from '@/common/acting-seller-id.util';
import { SeoResolutionService, SeoEntityType } from '../services/seo-resolution.service';
import { SeoResponseInterceptor } from '../seo-response.interceptor';
import { StorefrontSeoController } from '../public/storefront-seo.controller';

const VALID_ENTITY_TYPES: SeoEntityType[] = ['product', 'category', 'store'];

/**
 * Lets a seller preview exactly what `SeoResolutionService` (the same
 * engine backing the public meta-delivery routes — Phase 1) will render for
 * one of their own entities, before it goes live. Read-only, computed on
 * the fly — no caching bypass needed here since a seller checking a preview
 * after an edit expects to see the freshly-invalidated result anyway.
 * Class-level `@RequirePermission` — every route here is view-only.
 */
@ApiTags('Seller SEO — Preview')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@RequirePermission('seo.view', 'seo.manage')
@UseInterceptors(SeoResponseInterceptor)
@Controller('api/store/:storeId/seo/preview')
export class SellerSeoPreviewController {
  constructor(
    private readonly resolution: SeoResolutionService,
    private readonly db: DatabaseService,
    private readonly storefrontSeo: StorefrontSeoController,
  ) {}

  /**
   * The page exactly as a search engine receives it from the live storefront (same function as the crawler document):
   * title, description, address, robots, social tags and structured data, for any address of the seller's own store.
   */
  @Get('page')
  async previewPage(@Req() req: any, @Param('storeId') storeId: string, @Query('path') path?: string) {
    await verifyStoreOwnershipStrict(this.db.repositories.storeModel, storeId, actingSellerId(req.user));
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: false })
      .select('name slug primaryDomain customDomains customDomain customDomainStatus seo privacyMode updatedAt faviconUrl _id').lean();
    if (!store) throw new NotFoundException('Store not found.');
    const wanted = typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') && path.length <= 300 ? path : '/';
    try {
      const meta: any = await this.storefrontSeo.metaForStore(store, wanted, { countHit: false });
      if (meta.redirect) return { found: true, redirectTo: meta.redirect, statusCode: meta.statusCode ?? 301, path: wanted };
      return {
        found: true,
        path: wanted,
        title: meta.title ?? '',
        description: meta.description ?? '',
        url: meta.url ?? '',
        canonicalUrl: meta.canonicalUrl ?? '',
        noindex: !!meta.noindex,
        ogTitle: meta.ogTitle ?? meta.title ?? '',
        ogDescription: meta.ogDescription ?? meta.description ?? '',
        ogImage: meta.ogImage ?? null,
        twitterCard: meta.twitterCard ?? (meta.ogImage ? 'summary_large_image' : 'summary'),
        jsonLd: meta.jsonLd ?? [],
      };
    } catch (err) {
      if (err instanceof NotFoundException) return { found: false, path: wanted, message: 'No page exists at this address, so a search engine would get a 404.' };
      throw err;
    }
  }

  @Get('schema/:entityType/:entityId')
  async previewSchema(@Req() req: any, @Param('storeId') storeId: string, @Param('entityType') entityType: string, @Param('entityId') entityId: string) {
    await this.assertOwnedEntity(storeId, entityType, entityId, actingSellerId(req.user));
    const resolved = await this.resolution.resolve(entityType as SeoEntityType, entityId);
    return { jsonLd: resolved.jsonLd };
  }

  @Get('social/:entityType/:entityId')
  async previewSocial(@Req() req: any, @Param('storeId') storeId: string, @Param('entityType') entityType: string, @Param('entityId') entityId: string) {
    await this.assertOwnedEntity(storeId, entityType, entityId, actingSellerId(req.user));
    const resolved = await this.resolution.resolve(entityType as SeoEntityType, entityId);
    return {
      ogTitle: resolved.ogTitle,
      ogDescription: resolved.ogDescription,
      ogImage: resolved.ogImage,
      twitterCard: resolved.twitterCard,
      url: resolved.url,
    };
  }

  private async assertOwnedEntity(storeId: string, entityType: string, entityId: string, sellerId: string) {
    if (!VALID_ENTITY_TYPES.includes(entityType as SeoEntityType)) {
      throw new BadRequestException(`entityType must be one of: ${VALID_ENTITY_TYPES.join(', ')}`);
    }
    await verifyStoreOwnershipStrict(this.db.repositories.storeModel, storeId, sellerId);
    if (entityType === 'product') {
      const product = await this.db.repositories.productModel.findOne({ _id: entityId, storeId }).lean();
      if (!product) throw new BadRequestException('Product does not belong to this store.');
    }
    // 'store' entityId is expected to equal :storeId itself; 'category' has no per-store ownership concept (platform-owned).
  }
}
