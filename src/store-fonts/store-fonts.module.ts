import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { UploadModule } from '../upload/upload.module';
import { StoreFont, StoreFontSchema } from './store-font.schema';
import { StoreFontsController } from './store-fonts.controller';
import { PublicStoreFontsController } from './public-store-fonts.controller';
import { StoreFontsService } from './store-fonts.service';

@Module({
  imports: [AuthModule, RedisModule, UploadModule, MongooseModule.forFeature([{ name: StoreFont.name, schema: StoreFontSchema }])],
  controllers: [StoreFontsController, PublicStoreFontsController],
  providers: [StoreFontsService],
})
export class StoreFontsModule {}
