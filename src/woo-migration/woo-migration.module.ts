/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { RedisModule } from '../redis/redis.module';
import { AdminWooMigrationController, WooMigrationController } from './woo-migration.controller';
import { WooMigrationService } from './woo-migration.service';
import { WooMigrationProcessor } from './woo-migration.processor';
import { WooIdLink, WooIdLinkSchema, WooMigration, WooMigrationSchema, WooUploadRecord, WooUploadRecordSchema } from './woo-migration.schemas';

/**
 * Move from WordPress (WooCommerce): connect a seller's WooCommerce store with REST API keys, or upload its export
 * files, and bring its products, categories, customers, order history, pages, blog posts and coupons into their
 * Solvexo store. Writes go through the same services as the Shopify move (looked up at run time with ModuleRef), so
 * this module adds no import cycles.
 */
@Module({
  imports: [
    // RedisModule is needed by JwtAuthGuard (see common/module-redis-import.spec.ts).
    RedisModule,
    MongooseModule.forFeature([
      { name: WooMigration.name, schema: WooMigrationSchema },
      { name: WooIdLink.name, schema: WooIdLinkSchema },
      { name: WooUploadRecord.name, schema: WooUploadRecordSchema },
    ]),
  ],
  controllers: [WooMigrationController, AdminWooMigrationController],
  providers: [WooMigrationService, WooMigrationProcessor],
  exports: [WooMigrationService],
})
export class WooMigrationModule {}
