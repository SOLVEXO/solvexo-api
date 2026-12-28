import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { PlatformPlansModule } from '../platform-plans/platform-plans.module';
import { B2BCatalog, B2BCatalogSchema } from '../b2b/b2b.schema';
import { StoreThemeModule } from '../store-theme/store-theme.module';
import { RolloutChangesService } from './rollout-changes.service';
import { Experiment, ExperimentSchema } from './experiment.schema';
import { ExperimentsController, PublicExperimentsController } from './experiments.controller';
import { ExperimentsService } from './experiments.service';

@Module({
  imports: [AuthModule, RedisModule, PlatformPlansModule, StoreThemeModule, MongooseModule.forFeature([{ name: Experiment.name, schema: ExperimentSchema }, { name: B2BCatalog.name, schema: B2BCatalogSchema }])],
  controllers: [ExperimentsController, PublicExperimentsController],
  providers: [ExperimentsService, RolloutChangesService],
  exports: [ExperimentsService],
})
export class ExperimentsModule {}
