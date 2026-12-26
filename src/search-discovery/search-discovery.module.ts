import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { SearchConfig, SearchConfigSchema, SearchMiss, SearchMissSchema, SearchEvent, SearchEventSchema } from './search-discovery.schema';
import { SearchAnalyticsService } from './search-analytics.service';
import { PublicSearchConfigController, PublicSearchEventsController, SearchDiscoveryController } from './search-discovery.controller';
import { SearchDiscoveryService } from './search-discovery.service';

@Module({
  imports: [AuthModule, RedisModule, MongooseModule.forFeature([{ name: SearchConfig.name, schema: SearchConfigSchema }, { name: SearchMiss.name, schema: SearchMissSchema }, { name: SearchEvent.name, schema: SearchEventSchema }])],
  controllers: [SearchDiscoveryController, PublicSearchConfigController, PublicSearchEventsController],
  providers: [SearchDiscoveryService, SearchAnalyticsService],
  exports: [SearchDiscoveryService],
})
export class SearchDiscoveryModule {}
