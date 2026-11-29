/* eslint-disable prettier/prettier */
import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, UseGuards, UsePipes, ValidationPipe } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { AdminSelf } from '../auth/decorators/admin-guards.decorator';
import { PayrollService, payActor } from './payroll.service';
import { ClaimDto, DecisionDto, EntryDto, LeaveDto, ListQueryDto, PayProfileDto, PayrollSettingsDto, PlanDto, ScoreDto } from './payroll.dto';

/**
 * Super Admin → People & Payroll, for Solvexo's own team.
 *  - `payroll.manage` (finance) and the owner: everything.
 *  - Every signed-in admin (`@AdminSelf`): their own pay, claims and leave, and — when finance has made them someone's
 *    manager — that team's incentives, claims and leave. The service checks who may see what on each call.
 */
@ApiTags('Admin Payroll')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('admin')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@RequirePermission('payroll.manage')
@Controller('api/admin/payroll')
export class PayrollController {
  constructor(private readonly payroll: PayrollService) {}

  // Own pay and team (any admin; checked in the service)

  @AdminSelf() @Get('me')
  me(@Req() req: any) { return this.payroll.me(payActor(req.user)); }

  @AdminSelf() @Get('team')
  team(@Req() req: any, @Query('month') month?: string) { return this.payroll.team(payActor(req.user), month); }

  @AdminSelf() @Get('staff')
  staff(@Req() req: any) { return this.payroll.staff(payActor(req.user)); }

  @AdminSelf() @Get('staff/:adminId')
  profile(@Req() req: any, @Param('adminId') adminId: string) { return this.payroll.getProfile(payActor(req.user), adminId); }

  @AdminSelf() @Get('staff/:adminId/earnings')
  earnings(@Req() req: any, @Param('adminId') adminId: string, @Query('month') month?: string) { return this.payroll.earnings(payActor(req.user), adminId, month); }

  @AdminSelf() @Get('staff/:adminId/leave-balance')
  balance(@Req() req: any, @Param('adminId') adminId: string) { return this.payroll.balances(payActor(req.user), adminId); }

  @AdminSelf() @Get('plans')
  plans(@Req() req: any) { return this.payroll.listPlans(payActor(req.user)); }

  @AdminSelf() @Get('settings')
  settings() { return this.payroll.settings().then((data) => ({ success: true, data })); }

  @AdminSelf() @Get('entries')
  entries(@Req() req: any, @Query() q: ListQueryDto) { return this.payroll.listEntries(payActor(req.user), q); }
  @AdminSelf() @Post('entries')
  addEntry(@Req() req: any, @Body() dto: EntryDto) { return this.payroll.addEntry(payActor(req.user), dto); }
  @AdminSelf() @Patch('entries/:id')
  decideEntry(@Req() req: any, @Param('id') id: string, @Body() dto: DecisionDto) { return this.payroll.decideEntry(payActor(req.user), id, dto); }
  @AdminSelf() @Delete('entries/:id')
  deleteEntry(@Req() req: any, @Param('id') id: string) { return this.payroll.deleteEntry(payActor(req.user), id); }

  @AdminSelf() @Get('scores')
  scores(@Req() req: any, @Query('month') month: string) { return this.payroll.listScores(payActor(req.user), month); }
  @AdminSelf() @Put('scores')
  score(@Req() req: any, @Body() dto: ScoreDto) { return this.payroll.saveScore(payActor(req.user), dto); }

  @AdminSelf() @Get('claims')
  claims(@Req() req: any, @Query() q: ListQueryDto) { return this.payroll.listClaims(payActor(req.user), q); }
  @AdminSelf() @Post('claims')
  addClaim(@Req() req: any, @Body() dto: ClaimDto) { return this.payroll.addClaim(payActor(req.user), dto); }
  @AdminSelf() @Patch('claims/:id')
  decideClaim(@Req() req: any, @Param('id') id: string, @Body() dto: DecisionDto) { return this.payroll.decideClaim(payActor(req.user), id, dto); }
  @AdminSelf() @Delete('claims/:id')
  deleteClaim(@Req() req: any, @Param('id') id: string) { return this.payroll.deleteClaim(payActor(req.user), id); }

  @AdminSelf() @Get('leave')
  leave(@Req() req: any, @Query() q: ListQueryDto) { return this.payroll.listLeave(payActor(req.user), q); }
  @AdminSelf() @Post('leave')
  requestLeave(@Req() req: any, @Body() dto: LeaveDto) { return this.payroll.requestLeave(payActor(req.user), dto); }
  @AdminSelf() @Patch('leave/:id')
  decideLeave(@Req() req: any, @Param('id') id: string, @Body() dto: DecisionDto) { return this.payroll.decideLeave(payActor(req.user), id, dto); }
  @AdminSelf() @Post('leave/:id/cancel')
  cancelLeave(@Req() req: any, @Param('id') id: string) { return this.payroll.cancelLeave(payActor(req.user), id); }

  // Finance only (payroll.manage)

  @Put('staff/:adminId')
  saveProfile(@Req() req: any, @Param('adminId') adminId: string, @Body() dto: PayProfileDto) { return this.payroll.saveProfile(payActor(req.user), adminId, dto); }

  @Post('plans')
  createPlan(@Req() req: any, @Body() dto: PlanDto) { return this.payroll.savePlan(payActor(req.user), null, dto); }
  @Put('plans/:id')
  updatePlan(@Req() req: any, @Param('id') id: string, @Body() dto: PlanDto) { return this.payroll.savePlan(payActor(req.user), id, dto); }
  @Delete('plans/:id')
  deletePlan(@Req() req: any, @Param('id') id: string) { return this.payroll.deletePlan(payActor(req.user), id); }

  @Put('settings')
  saveSettings(@Req() req: any, @Body() dto: PayrollSettingsDto) { return this.payroll.saveSettings(payActor(req.user), dto); }
}
