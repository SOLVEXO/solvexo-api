import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { DigitalKeyStock, DigitalKeyStockSchema } from '../licenses/key-stock.schema';
import { StoreController } from './store.controller';
import { StoreService } from './store.service';
import { CustomDomainsController } from './custom-domains.controller';
import { CustomDomainsService } from './custom-domains.service';
import { StoreTaxRegionsImportController } from './store-tax-regions-import.controller';
import { DeveloperStoresController } from './developer-stores.controller';
import { DevelopmentStoresService } from './development-stores.service';
import { VercelDomainsService } from './vercel-domains.service';
import { DomainDnsGuideService } from './domain-dns-guide.service';
import { AuthModule } from '@/auth/auth.module';
import { RedisModule } from '@/redis/redis.module';
import { AdminConfigModule } from '@/admin-config/admin-config.module';
import { MarketingModule } from '@/marketing/marketing.module';
import { UploadModule } from '@/upload/upload.module';
import { StoreThemeModule } from '../store-theme/store-theme.module';
import { StorePagesModule } from '../store-pages/store-pages.module';
import { CollectionsModule } from '../collections/collections.module';
import { ExchangeRateModule } from '../exchange-rate/exchange-rate.module';
import { MarketsModule } from '../markets/markets.module';

import { StorefrontAccessService } from '../storefront/storefront-access.service';

import { SearchDiscoveryModule } from '../search-discovery/search-discovery.module';
import { SellerTrustModule } from '../seller-trust/seller-trust.module';

@Module({
  imports: [MongooseModule.forFeature([{ name: DigitalKeyStock.name, schema: DigitalKeyStockSchema }]), SearchDiscoveryModule, SellerTrustModule, AuthModule, RedisModule, AdminConfigModule, MarketingModule, UploadModule, StoreThemeModule, StorePagesModule, CollectionsModule, ExchangeRateModule, MarketsModule],
  controllers: [StoreController, CustomDomainsController, StoreTaxRegionsImportController, DeveloperStoresController],
  providers: [StoreService, StorefrontAccessService, CustomDomainsService, VercelDomainsService, DomainDnsGuideService, DevelopmentStoresService],
  exports: [StoreService, StorefrontAccessService, CustomDomainsService],
})
export class StoreModule {}
