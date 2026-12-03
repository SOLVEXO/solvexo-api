/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { RedisModule } from '../redis/redis.module';
import { AdminShopifyMigrationController, ShopifyMigrationController } from './shopify-migration.controller';
import { ShopifyMigrationService } from './shopify-migration.service';
import { ShopifyMigrationProcessor } from './shopify-migration.processor';
import { ShopifyIdLink, ShopifyIdLinkSchema, ShopifyMigration, ShopifyMigrationSchema } from './shopify-migration.schemas';

/**
 * Move from Shopify: connect a seller's Shopify store and bring its products, collections, customers, order history,
 * pages, blog posts and discount codes into their Solvexo store. The services it writes through (products, customers,
 * pages…) are looked up at run time (ModuleRef), so this module adds no import cycles.
 */
@Module({
  imports: [
    // RedisModule is needed by JwtAuthGuard (see common/module-redis-import.spec.ts).
    RedisModule,
    MongooseModule.forFeature([
      { name: ShopifyMigration.name, schema: ShopifyMigrationSchema },
      { name: ShopifyIdLink.name, schema: ShopifyIdLinkSchema },
    ]),
  ],
  controllers: [ShopifyMigrationController, AdminShopifyMigrationController],
  providers: [ShopifyMigrationService, ShopifyMigrationProcessor],
  exports: [ShopifyMigrationService],
})
export class ShopifyMigrationModule {}
