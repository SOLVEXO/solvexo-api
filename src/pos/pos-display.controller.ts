/* eslint-disable prettier/prettier */
import { BadRequestException, Body, Controller, Get, Param, Put, Query, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { FeatureFlagGuard } from '../admin-config/guards/feature-flag.guard';
import { RequireFeature } from '../admin-config/decorators/require-feature.decorator';
import { PosAuthGuard } from './guards/pos-auth.guard';
import { PosDeviceScopeInterceptor } from './pos-device-scope';
import { PosDisplayService } from './pos-display.service';

/** L4 — relay for the customer-facing display (the LAN path needs no server). Store devices only. */
@ApiTags('POS customer display')
@ApiBearerAuth()
@UseGuards(FeatureFlagGuard)
@UseInterceptors(PosDeviceScopeInterceptor)
@RequireFeature('posMode')
@Controller('api/pos/display')
export class PosDisplayController {
  constructor(private readonly svc: PosDisplayService) {}

  private same(req: any, storeId: string) {
    if (req?.user?.posDevice && req.user.posDevice.storeId !== storeId) throw new BadRequestException({ code: 'POS_WRONG_STORE', message: 'This device belongs to another store' });
  }

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Put(':storeId/:pairId')
  publish(@Req() req: any, @Param('storeId') s: string, @Param('pairId') p: string, @Body() b: any) { this.same(req, s); return this.svc.publish(s, p, b?.state); }

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get(':storeId/:pairId')
  poll(@Req() req: any, @Param('storeId') s: string, @Param('pairId') p: string, @Query() q: any) { this.same(req, s); return this.svc.poll(s, p, q?.since, q?.wait === undefined ? undefined : Number(q.wait)); }
}
