import { Module } from '@nestjs/common';
import { CartController } from './cart.controller';
import { CartService } from './cart.service';
import { AuthModule } from '@/auth/auth.module';
import { RedisModule } from '@/redis/redis.module';
import { B2BModule } from '@/b2b/b2b.module';
import { MembershipsModule } from '@/memberships/memberships.module';
import { TicketsModule } from '@/tickets/tickets.module';
import { DiscountsModule } from '@/discounts/discounts.module';

@Module({
  imports: [AuthModule, RedisModule, B2BModule, MembershipsModule, TicketsModule, DiscountsModule],
  controllers: [CartController],
  providers: [CartService],
  exports: [CartService],
})
export class CartModule {}
