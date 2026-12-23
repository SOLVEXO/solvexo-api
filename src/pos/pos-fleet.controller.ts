/* eslint-disable prettier/prettier */
import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { PosAuthGuard } from './guards/pos-auth.guard';
import { PosDeviceScopeInterceptor } from './pos-device-scope';
import { PosFleetService } from './pos-fleet.service';

/** L12 — fleet for the admin dashboard + "What's new" for the tills. See FLEET_ADMIN_API.md. */
@ApiTags('POS fleet')
@ApiBearerAuth()
@Controller('api/pos/fleet')
export class PosFleetController {
  constructor(private readonly svc: PosFleetService) {}

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @UseInterceptors(PosDeviceScopeInterceptor) @Post('heartbeat')
  heartbeat(@Req() req: any, @Body() b: any) { return this.svc.heartbeat(req, b); }

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get('whats-new')
  whatsNew(@Query('since') since?: string) { return this.svc.whatsNew(since); }

  @RequirePermission('content.manage') @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard) @Roles('admin') @Get('admin/release-notes')
  adminList() { return this.svc.adminList(); }
  @RequirePermission('content.manage') @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard) @Roles('admin') @Post('admin/release-notes')
  adminCreate(@Body() b: any) { return this.svc.adminCreate(b); }
  @RequirePermission('content.manage') @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard) @Roles('admin') @Put('admin/release-notes/:id')
  adminUpdate(@Param('id') id: string, @Body() b: any) { return this.svc.adminUpdate(id, b); }
  @RequirePermission('content.manage') @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard) @Roles('admin') @Delete('admin/release-notes/:id')
  adminDelete(@Param('id') id: string) { return this.svc.adminDelete(id); }

  @UseGuards(JwtAuthGuard, RolesGuard) @Roles('seller') @Get('store/:storeId')
  fleet(@Req() req: any, @Param('storeId') s: string) { return this.svc.fleet(req.user.userId, s); }

  @UseGuards(JwtAuthGuard, RolesGuard) @Roles('seller') @Post('store/:storeId/:deviceId/logout')
  logout(@Req() req: any, @Param('storeId') s: string, @Param('deviceId') d: string) { return this.svc.remoteLogout(req.user.userId, s, d); }
}
