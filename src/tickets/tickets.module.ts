import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { Ticket, TicketSchema } from './ticket.schema';
import { TicketSeatHold, TicketSeatHoldSchema } from './seat-hold.schema';
import { TicketsService } from './tickets.service';
import { BuyerTicketsController, PublicTicketSeatsController, SellerTicketsController } from './tickets.controller';

@Module({
  imports: [AuthModule, RedisModule, MongooseModule.forFeature([{ name: Ticket.name, schema: TicketSchema }, { name: TicketSeatHold.name, schema: TicketSeatHoldSchema }])],
  controllers: [BuyerTicketsController, SellerTicketsController, PublicTicketSeatsController],
  providers: [TicketsService],
  exports: [TicketsService],
})
export class TicketsModule {}
