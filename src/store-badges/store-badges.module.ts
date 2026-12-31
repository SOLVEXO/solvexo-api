/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ProductQuestion, ProductQuestionSchema } from '../product-questions/product-question.schema';
import { AuthModule } from '../auth/auth.module';
import { WhatsAppChatMessage, WhatsAppChatMessageSchema } from '../integrations/schemas/whatsapp-chat-message.schema';
import { RedisModule } from '../redis/redis.module';
import { StoreBadgesController } from './store-badges.controller';
import { StoreBadgesService } from './store-badges.service';

// AuthModule + RedisModule: JwtAuthGuard needs them (see NotificationsModule's note).
@Module({
  imports: [AuthModule, RedisModule, MongooseModule.forFeature([{ name: ProductQuestion.name, schema: ProductQuestionSchema }, { name: WhatsAppChatMessage.name, schema: WhatsAppChatMessageSchema }])],
  controllers: [StoreBadgesController],
  providers: [StoreBadgesService],
})
export class StoreBadgesModule {}
