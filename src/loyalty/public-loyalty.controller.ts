import { Controller, Get, Param } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { LoyaltyService } from './loyalty.service';

/** No login: the storefront's floating Rewards button is shown to visitors too. */
@ApiTags('Loyalty & Rewards')
@Controller('api/public/loyalty')
export class PublicLoyaltyController {
  constructor(private readonly loyaltyService: LoyaltyService) {}

  @Get(':storeId')
  getProgram(@Param('storeId') storeId: string) {
    return this.loyaltyService.getPublicProgram(storeId);
  }
}
