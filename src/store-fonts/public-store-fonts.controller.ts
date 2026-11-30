import { Controller, Get, Param, UseInterceptors } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PublicCache, PublicCacheInterceptor } from '../storefront/public-cache.interceptor';
import { PUBLIC_BROWSE_LIMIT } from '../storefront/public-throttle';
import { StoreFontsService } from './store-fonts.service';

/** The fonts a store uploaded, for the storefront to load. No auth: font files are public once a store uses them. */
@ApiTags('Store fonts (public)')
@Throttle(PUBLIC_BROWSE_LIMIT)
@Controller('api/public/store-fonts')
export class PublicStoreFontsController {
  constructor(private readonly service: StoreFontsService) {}

  @UseInterceptors(PublicCacheInterceptor)
  @PublicCache(60)
  @Get(':storeId')
  list(@Param('storeId') storeId: string) {
    return this.service.listPublic(storeId);
  }
}
