import { rolloutThemeFor } from '../common/rollout-context';
import { Controller, Get, Param, UseGuards, UseInterceptors, Query, Req } from '@nestjs/common';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { ApiTags } from '@nestjs/swagger';
import { PublicCache, PublicCacheInterceptor } from './public-cache.interceptor';
import { Throttle } from '@nestjs/throttler';
import { PUBLIC_BROWSE_LIMIT } from './public-throttle';
import { StorePagesService } from '../store-pages/store-pages.service';

// Public — no auth. Backs the real storefront routes: `/:slug` (home),
// `/:slug/pages/:pageSlug` (custom page). Own controller, same reasoning as
// PublicStoreBannerController/PublicStoreThemeController.
@ApiTags('Store Pages (public)')
@Throttle(PUBLIC_BROWSE_LIMIT)
@Controller('api/public/store-pages')
export class PublicStorePagesController {
  constructor(private readonly storePagesService: StorePagesService) {}

  @UseInterceptors(PublicCacheInterceptor)
  @PublicCache(15, undefined, { cdn: false })
  @Get(':storeId/home')
  async getHome(@Param('storeId') storeId: string, @Query('rollout') rollout?: string) {
    return this.storePagesService.getPublicHome(storeId, await rolloutThemeFor(storeId, rollout));
  }

  @UseInterceptors(PublicCacheInterceptor)
  @PublicCache(15, undefined, { cdn: false })
  @Get(':storeId/list')
  list(@Param('storeId') storeId: string) {
    return this.storePagesService.listPublicPages(storeId);
  }

  // The optional guard reads the caller's token (if any) so a member can read a members-only page. A request that carries a token
  // is never served from the shared cache, and an anonymous request is only ever cached with the locked notice.
  @UseGuards(OptionalJwtAuthGuard)
  @UseInterceptors(PublicCacheInterceptor)
  @PublicCache(15, undefined, { cdn: false })
  @Get(':storeId/page/:slug')
  async getPage(@Req() req: any, @Param('storeId') storeId: string, @Param('slug') slug: string, @Query('locale') locale?: string, @Query('rollout') rollout?: string) {
    return this.storePagesService.getPublicPage(storeId, slug, locale, req.user ?? null, await rolloutThemeFor(storeId, rollout));
  }
}
