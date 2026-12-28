/* eslint-disable prettier/prettier */
import { StoreMailService } from './store-mail.service';
import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AiTextModule } from '../ai/ai-text.module';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { NotificationsGateway } from './notifications.gateway';
import { NotificationsProcessor } from './notifications.processor';
import { StoreNotificationSettingsController } from './store-notification-settings.controller';
import { AdminEmailHealthController } from './admin-email-health.controller';
import { EmailHealthService } from './email-health.service';
import { MemoryMonitorService } from '../common/memory-monitor.service';
import { StoreNotificationSettingsService } from './store-notification-settings.service';
import { FirebaseAdminService } from '../firebase/firebase.config';
import { EmailService } from '../otp/services/email.service';
import { QueueModule } from '../queues/queue.module';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { IntegrationsModule } from '../integrations/integrations.module';

// Global so OrdersService/PaymentService/MessagingService/LoyaltyService/etc.
// can inject NotificationsService directly without importing this module
// everywhere (same pattern as SubscriptionsModule/LoyaltyModule).
//
// AuthModule + RedisModule are required here even though this module doesn't
// call AuthService directly — JwtAuthGuard (used on NotificationsController)
// depends on RedisService for its session check, and any module that uses
// JwtAuthGuard must import both or the guard 500s with
// "Cannot read properties of undefined (reading 'isConnected')" (see
// MessagingModule for the same pattern).
@Global()
@Module({
  imports: [
    ConfigModule,
    QueueModule,
    AuthModule,
    RedisModule,
    IntegrationsModule,
    AiTextModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET'),
      }),
    }),
  ],
  controllers: [NotificationsController, StoreNotificationSettingsController, AdminEmailHealthController],
  providers: [NotificationsService, StoreMailService, StoreNotificationSettingsService, EmailHealthService, MemoryMonitorService, NotificationsGateway, NotificationsProcessor, FirebaseAdminService, EmailService],
  exports: [NotificationsService, FirebaseAdminService],
})
export class NotificationsModule {}
