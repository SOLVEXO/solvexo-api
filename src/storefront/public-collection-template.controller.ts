import { rolloutThemeFor } from '../common/rollout-context';
import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CollectionTemplateService } from '../collection-template/collection-template.service';
import { ResourceTemplateType } from '../collection-template/schemas/collection-template.schema';

// Public — no auth. Backs the real storefront routes `/collections/:slugOrId`
// and `/product/:slug` (surrounding-sections template resolution). Same
// reasoning/shape as `PublicStorePagesController`.
@ApiTags('Resource Templates (public)')
@Controller('api/public/collection-template')
export class PublicCollectionTemplateController {
  constructor(
    private readonly collectionTemplateService: CollectionTemplateService,
  ) {}

  @Get(':storeId')
  async get(@Param('storeId') storeId: string, @Query('resourceType') resourceType?: string, @Query('templateKey') templateKey?: string, @Query('rollout') rollout?: string): Promise<any> {
    // The public storefront always resolves the active theme. Accepting an
    // installed-theme ID here would expose published templates from private,
    // inactive theme drafts through an unauthenticated endpoint. Only the theme of a RUNNING theme test can be named (by the test).
    return this.collectionTemplateService.getPublic(storeId, (resourceType as ResourceTemplateType) ?? 'collection', templateKey, await rolloutThemeFor(storeId, rollout));
  }
}
