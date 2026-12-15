import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { Ticket, TicketSchema } from './ticket.schema';
import { TicketsService } from './tickets.service';
import { BuyerTicketsController, SellerTicketsController } from './tickets.controller';

@Module({
  imports: [AuthModule, RedisModule, MongooseModule.forFeature([{ name: Ticket.name, schema: TicketSchema }])],
  controllers: [BuyerTicketsController, SellerTicketsController],
  providers: [TicketsService],
  exports: [TicketsService],
})
export class TicketsModule {}
