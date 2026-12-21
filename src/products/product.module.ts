import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { DigitalKeyStock, DigitalKeyStockSchema } from '../licenses/key-stock.schema';
import { DigitalAccessModule } from '../digital-access/digital-access.module';
import { productController } from './products.controller';
import { ImportJobsController } from './import-jobs.controller';
import { ProductsService } from './products.service';
import { ImportJobsService } from './import-jobs.service';
import { ProductImportProcessor } from './product-import.processor';
import { EducationLevelService } from './education-level.service';
import { CatalogIntegrityService } from './catalog-integrity.service';
import { AuthModule } from '@/auth/auth.module';
import { RedisModule } from '@/redis/redis.module';
import { AdminConfigModule } from '@/admin-config/admin-config.module';
import { MarketingModule } from '@/marketing/marketing.module';
import { UploadModule } from '@/upload/upload.module';
import { ProductVariantsModule } from '@/product-variants/product-variants.module';
import { MembershipsModule } from '@/memberships/memberships.module';

@Module({
  imports: [
    // Read-only: the product page asks "does this key-stock product still have an unsold key".
    MongooseModule.forFeature([{ name: DigitalKeyStock.name, schema: DigitalKeyStockSchema }]),
    DigitalAccessModule,
    AuthModule,
    RedisModule,
    AdminConfigModule,
    MarketingModule,
    UploadModule,
    ProductVariantsModule,
    MembershipsModule,
  ],
  controllers: [productController, ImportJobsController],
  providers: [ProductsService, EducationLevelService, CatalogIntegrityService, ImportJobsService, ProductImportProcessor],
  exports: [ProductsService],
})
export class ProductsModule {}
