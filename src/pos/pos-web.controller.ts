/* eslint-disable prettier/prettier */
import { Body, Controller, Delete, Get, Headers, NotFoundException, Param, Patch, Post, Query, Req, Res, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { isValidObjectId } from 'mongoose';
import { AuditStoreWrites } from '@/activity-log/audit-store-writes';
import { DatabaseService } from '@/database/databaseservice';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { FeatureFlagGuard } from '../admin-config/guards/feature-flag.guard';
import { RequireFeature } from '../admin-config/decorators/require-feature.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor';
import { InventoryService } from '../inventory/inventory.service';
import { PosService } from './pos.service';
import { PosDeviceService } from './pos-device.service';
import { PosReceiptService } from './pos-receipt.service';
import { PosInventoryService } from './pos-inventory.service';
import { PosPlanGuard } from './guards/pos-plan.guard';
import { CreateEmployeeDto } from './dto/create-employee.dto';
import { UpdateEmployeeDto } from './dto/update-employee.dto';
import { ResetPinDto } from './dto/reset-pin.dto';
import { RefundSaleDto } from './dto/refund-sale.dto';
import { CashAdjustmentDto } from './dto/cash-adjustment.dto';
import { ForceCloseSessionDto } from './dto/force-close-session.dto';
import { UpdateRegisterDto } from './dto/update-register.dto';
import { UpdateShiftDto } from './dto/update-shift.dto';
import { UpdatePosSettingsDto } from './dto/update-pos-settings.dto';

/**
 * THE WEB POS BACK OFFICE — what the seller (and store staff with `pos.*` permissions) manage from the dashboard: today's numbers,
 * sales and refunds, shifts and cash, devices and the PIN team, reports, audit log and POS settings. It does NOT ring up sales:
 * the till is the POS app, which keeps using `api/pos/...` (device token + PIN) untouched.
 *
 * Every route is `api/pos-web/:storeId/...` so that
 *   1. `PermissionsGuard` pins a staff caller to their own store (any storeId must equal `user.storeId`),
 *   2. `PosPlanGuard` refuses a store whose plan has no POS (Basic) — reads included,
 *   3. each route names ONE `pos.*` permission (the seller/owner always passes; staff need the key in their role).
 * Ids of a sale / session / employee in the path are checked to belong to `:storeId`, so a staff member can never reach another
 * store of the same owner. The work itself is done by the same `PosService` the till uses, called as the OWNER (`actingSellerId`).
 */
@ApiTags('POS web')
@ApiBearerAuth()
@UseGuards(FeatureFlagGuard, JwtAuthGuard, RolesGuard, PermissionsGuard, PosPlanGuard)
@RequireFeature('posMode')
@Roles('seller', 'staff')
@Controller('api/pos-web/:storeId')
export class PosWebController {
  constructor(
    private readonly pos: PosService,
    private readonly devices: PosDeviceService,
    private readonly receipts: PosReceiptService,
    private readonly inventory: InventoryService,
    private readonly posInv: PosInventoryService,
    private readonly db: DatabaseService,
  ) {}

  // ── store pinning for ids that carry no storeId of their own ───────────────────────────────────
  private async assertSale(storeId: string, saleId: string) {
    const s: any = isValidObjectId(saleId) ? await this.db.repositories.saleModel.findById(saleId).select('storeId').lean() : null;
    if (!s || String(s.storeId) !== storeId) throw new NotFoundException('Sale not found');
  }
  private async assertSession(storeId: string, sessionId: string) {
    const s: any = isValidObjectId(sessionId) ? await this.db.repositories.registerSessionModel.findById(sessionId).select('storeId').lean() : null;
    if (!s || String(s.storeId) !== storeId) throw new NotFoundException('Shift not found');
  }
  private async assertEmployee(storeId: string, employeeId: string) {
    const e: any = isValidObjectId(employeeId) ? await this.db.repositories.employeeModel.findOne({ _id: employeeId, storeId, isDelete: false }).select('_id').lean() : null;
    if (!e) throw new NotFoundException('Team member not found');
  }

  /** A 2-minute manager session for the till's money actions (see PosService.webManagerToken). Only called after the guards have passed. */
  private mgr(req: any, storeId: string): string {
    return this.pos.webManagerToken(storeId, actingSellerId(req.user), String(req.user.userId));
  }

  // ═══ OVERVIEW ═══════════════════════════════════════════════════════════════════════════════════
  @RequirePermission('pos.view')
  @Get('overview')
  async overview(@Req() req: any, @Param('storeId') storeId: string) {
    const sid = actingSellerId(req.user);
    const res: any = await this.pos.getDashboard(sid, storeId, undefined);
    const low: any = await this.inventory.getLowStockSummary(sid, storeId).catch(() => null);
    res.data.lowStock = low?.data ?? null;
    res.data.expiring = await this.posInv.expiringSummary(storeId).catch(() => null);
    return res;
  }

  // ═══ SALES ═════════════════════════════════════════════════════════════════════════════════════
  @RequirePermission('pos.view')
  @Get('sales')
  sales(@Req() req: any, @Param('storeId') storeId: string, @Query() query: any) {
    return this.pos.getSales(actingSellerId(req.user), { ...query, storeId });
  }

  // static segment first — before `sales/:saleId`
  @RequirePermission('pos.view')
  @Get('sales/needs-review')
  needsReview(@Req() req: any, @Param('storeId') storeId: string) {
    return this.pos.getSalesNeedingReview(actingSellerId(req.user), storeId);
  }

  @RequirePermission('pos.view')
  @Get('sales/:saleId')
  async sale(@Req() req: any, @Param('storeId') storeId: string, @Param('saleId') saleId: string) {
    await this.assertSale(storeId, saleId);
    return this.pos.getSaleById(actingSellerId(req.user), saleId);
  }

  @RequirePermission('pos.view')
  @Get('sales/:saleId/documents')
  async documents(@Req() req: any, @Param('storeId') storeId: string, @Param('saleId') saleId: string) {
    await this.assertSale(storeId, saleId);
    return this.receipts.documentsOf(actingSellerId(req.user), saleId);
  }

  @RequirePermission('pos.sales.manage')
  @Get('sales/:saleId/receipt-link')
  async receiptLink(@Req() req: any, @Param('storeId') storeId: string, @Param('saleId') saleId: string) {
    await this.assertSale(storeId, saleId);
    return this.receipts.getLink(actingSellerId(req.user), saleId);
  }

  @RequirePermission('pos.sales.manage')
  @AuditStoreWrites('pos_sale', 'finance')
  @Post('sales/:saleId/resolve-review')
  async resolveReview(@Req() req: any, @Param('storeId') storeId: string, @Param('saleId') saleId: string, @Body('note') note: string) {
    await this.assertSale(storeId, saleId);
    return this.pos.resolveSaleReview(actingSellerId(req.user), saleId, note, this.mgr(req, storeId));
  }

  @RequirePermission('pos.refund')
  @AuditStoreWrites('pos_sale', 'finance')
  @UseInterceptors(IdempotencyInterceptor)
  @Post('sales/:saleId/refund')
  async refund(@Req() req: any, @Param('storeId') storeId: string, @Param('saleId') saleId: string, @Body() dto: RefundSaleDto, @Headers('idempotency-key') key?: string) {
    await this.assertSale(storeId, saleId);
    return this.pos.refundSale(actingSellerId(req.user), saleId, dto, this.mgr(req, storeId), key);
  }

  @RequirePermission('pos.refund')
  @AuditStoreWrites('pos_sale', 'finance')
  @UseInterceptors(IdempotencyInterceptor)
  @Post('sales/:saleId/void')
  async voidSale(@Req() req: any, @Param('storeId') storeId: string, @Param('saleId') saleId: string, @Body() dto: { reason?: string; reasonCode?: string; registerId?: string }) {
    await this.assertSale(storeId, saleId);
    return this.pos.voidSale(actingSellerId(req.user), saleId, dto ?? {}, this.mgr(req, storeId));
  }

  // ═══ SHIFTS & CASH ═════════════════════════════════════════════════════════════════════════════
  @RequirePermission('pos.view')
  @Get('sessions')
  sessions(@Req() req: any, @Param('storeId') storeId: string, @Query() query: any) {
    return this.pos.getSessionHistory(actingSellerId(req.user), storeId, query);
  }

  @RequirePermission('pos.view')
  @Get('sessions/active')
  activeSession(@Req() req: any, @Param('storeId') storeId: string, @Query('registerId') registerId: string) {
    return this.pos.getActiveSession(actingSellerId(req.user), storeId, registerId);
  }

  @RequirePermission('pos.view')
  @Get('sessions/:sessionId/report')
  async sessionReport(@Req() req: any, @Param('storeId') storeId: string, @Param('sessionId') sessionId: string) {
    await this.assertSession(storeId, sessionId);
    return this.pos.getSessionReport(actingSellerId(req.user), sessionId);
  }

  @RequirePermission('pos.cash.manage')
  @AuditStoreWrites('pos_session', 'finance')
  @UseInterceptors(IdempotencyInterceptor)
  @Post('sessions/:sessionId/cash-adjustment')
  async cashAdjustment(@Req() req: any, @Param('storeId') storeId: string, @Param('sessionId') sessionId: string, @Body() dto: CashAdjustmentDto) {
    await this.assertSession(storeId, sessionId);
    return this.pos.cashInOut(actingSellerId(req.user), sessionId, dto, this.mgr(req, storeId));
  }

  @RequirePermission('pos.cash.manage')
  @AuditStoreWrites('pos_session', 'finance')
  @Post('sessions/:sessionId/force-close')
  async forceClose(@Req() req: any, @Param('storeId') storeId: string, @Param('sessionId') sessionId: string, @Body() dto: ForceCloseSessionDto) {
    await this.assertSession(storeId, sessionId);
    return this.pos.forceCloseSession(actingSellerId(req.user), sessionId, dto);
  }

  // ═══ REGISTERS & DEVICES ═══════════════════════════════════════════════════════════════════════
  @RequirePermission('pos.view')
  @Get('registers')
  registers(@Req() req: any, @Param('storeId') storeId: string) {
    return this.pos.listRegisters(actingSellerId(req.user), storeId);
  }

  @RequirePermission('pos.devices.manage')
  @AuditStoreWrites('pos_register', 'settings')
  @Post('registers')
  addRegister(@Req() req: any, @Param('storeId') storeId: string, @Body() body: any) {
    return this.pos.addRegister(actingSellerId(req.user), storeId, body);
  }

  @RequirePermission('pos.devices.manage')
  @AuditStoreWrites('pos_register', 'settings')
  @Patch('registers/:registerId')
  updateRegister(@Req() req: any, @Param('storeId') storeId: string, @Param('registerId') registerId: string, @Body() dto: UpdateRegisterDto) {
    return this.pos.updateRegister(actingSellerId(req.user), storeId, registerId, dto);
  }

  @RequirePermission('pos.devices.manage')
  @AuditStoreWrites('pos_register', 'settings')
  @Delete('registers/:registerId')
  removeRegister(@Req() req: any, @Param('storeId') storeId: string, @Param('registerId') registerId: string) {
    return this.pos.removeRegister(actingSellerId(req.user), storeId, registerId);
  }

  @RequirePermission('pos.view')
  @Get('devices')
  listDevices(@Req() req: any, @Param('storeId') storeId: string) {
    return this.devices.list(actingSellerId(req.user), storeId);
  }

  @RequirePermission('pos.devices.manage')
  @AuditStoreWrites('pos_device', 'security')
  @Post('devices/:deviceId/revoke')
  revokeDevice(@Req() req: any, @Param('storeId') storeId: string, @Param('deviceId') deviceId: string) {
    return this.devices.revoke(actingSellerId(req.user), storeId, deviceId);
  }

  // ═══ TEAM (the PIN employees of the till) ══════════════════════════════════════════════════════
  @RequirePermission('pos.view')
  @Get('employees')
  employees(@Req() req: any, @Param('storeId') storeId: string) {
    return this.pos.getEmployees(actingSellerId(req.user), storeId);
  }

  @RequirePermission('pos.team.manage')
  @AuditStoreWrites('pos_employee', 'security')
  @Post('employees')
  addEmployee(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: CreateEmployeeDto) {
    return this.pos.addEmployee(actingSellerId(req.user), { ...dto, storeId }, req.ip, req.headers['user-agent']);
  }

  @RequirePermission('pos.team.manage')
  @AuditStoreWrites('pos_employee', 'security')
  @Patch('employees/:employeeId')
  async updateEmployee(@Req() req: any, @Param('storeId') storeId: string, @Param('employeeId') employeeId: string, @Body() dto: UpdateEmployeeDto) {
    await this.assertEmployee(storeId, employeeId);
    return this.pos.updateEmployeeV2(actingSellerId(req.user), storeId, employeeId, dto);
  }

  @RequirePermission('pos.team.manage')
  @AuditStoreWrites('pos_employee', 'security')
  @Delete('employees/:employeeId')
  async removeEmployee(@Req() req: any, @Param('storeId') storeId: string, @Param('employeeId') employeeId: string) {
    await this.assertEmployee(storeId, employeeId);
    return this.pos.removeEmployeeV2(actingSellerId(req.user), storeId, employeeId);
  }

  @RequirePermission('pos.team.manage')
  @AuditStoreWrites('pos_employee', 'security')
  @Post('employees/:employeeId/unlock-pin')
  async unlockPin(@Req() req: any, @Param('storeId') storeId: string, @Param('employeeId') employeeId: string) {
    await this.assertEmployee(storeId, employeeId);
    return this.pos.unlockPin(actingSellerId(req.user), storeId, employeeId);
  }

  @RequirePermission('pos.team.manage')
  @AuditStoreWrites('pos_employee', 'security')
  @Post('employees/:employeeId/reset-pin')
  async resetPin(@Req() req: any, @Param('storeId') storeId: string, @Param('employeeId') employeeId: string, @Body() dto: ResetPinDto) {
    await this.assertEmployee(storeId, employeeId);
    return this.pos.resetPin(actingSellerId(req.user), storeId, employeeId, dto);
  }

  // work shifts of the team (the roster templates), not cash shifts
  @RequirePermission('pos.view')
  @Get('work-shifts')
  workShifts(@Req() req: any, @Param('storeId') storeId: string) {
    return this.pos.listShifts(actingSellerId(req.user), storeId);
  }

  @RequirePermission('pos.team.manage')
  @AuditStoreWrites('pos_work_shift', 'settings')
  @Post('work-shifts')
  addWorkShift(@Req() req: any, @Param('storeId') storeId: string, @Body() body: any) {
    return this.pos.addShift(actingSellerId(req.user), storeId, body);
  }

  @RequirePermission('pos.team.manage')
  @AuditStoreWrites('pos_work_shift', 'settings')
  @Patch('work-shifts/:shiftId')
  updateWorkShift(@Req() req: any, @Param('storeId') storeId: string, @Param('shiftId') shiftId: string, @Body() dto: UpdateShiftDto) {
    return this.pos.updateShift(actingSellerId(req.user), storeId, shiftId, dto);
  }

  @RequirePermission('pos.team.manage')
  @AuditStoreWrites('pos_work_shift', 'settings')
  @Delete('work-shifts/:shiftId')
  deleteWorkShift(@Req() req: any, @Param('storeId') storeId: string, @Param('shiftId') shiftId: string, @Query('force') force: string) {
    return this.pos.deleteShift(actingSellerId(req.user), storeId, shiftId, force === 'true');
  }

  // ═══ REPORTS & AUDIT ═══════════════════════════════════════════════════════════════════════════
  @RequirePermission('pos.reports.view')
  @Get('reports/daily')
  dailyReport(@Req() req: any, @Param('storeId') storeId: string, @Query() query: any) {
    return this.pos.getDailyReport(actingSellerId(req.user), storeId, query);
  }

  @RequirePermission('pos.reports.view')
  @Get('reports/range')
  rangeReport(@Req() req: any, @Param('storeId') storeId: string, @Query() query: any) {
    return this.pos.getDateRangeReport(actingSellerId(req.user), storeId, query);
  }

  @RequirePermission('pos.reports.view')
  @Get('reports/daily/export')
  async exportDaily(@Req() req: any, @Param('storeId') storeId: string, @Query() query: any, @Res() res: Response) {
    const csv = await this.pos.exportDailyReportCsv(actingSellerId(req.user), storeId, query);
    const filename = `pos-report-${query.date ?? new Date().toISOString().split('T')[0]}.csv`;
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  }

  @RequirePermission('pos.reports.view')
  @Get('reports/register/:registerId')
  async registerReport(@Req() req: any, @Param('storeId') storeId: string, @Param('registerId') registerId: string, @Query() query: any) {
    const sid = actingSellerId(req.user);
    await this.pos.getRegisterById(sid, storeId, registerId); // throws when the register is not this store's
    return this.pos.getRegisterReport(sid, registerId, query);
  }

  @RequirePermission('pos.reports.view')
  @Get('reports/employee/:employeeId')
  async employeeReport(@Req() req: any, @Param('storeId') storeId: string, @Param('employeeId') employeeId: string, @Query() query: any) {
    await this.assertEmployee(storeId, employeeId);
    return this.pos.getEmployeeReport(actingSellerId(req.user), employeeId, query);
  }

  @RequirePermission('pos.reports.view')
  @Get('audit-logs')
  auditLogs(@Req() req: any, @Param('storeId') storeId: string, @Query() query: any) {
    return this.pos.getAuditLogs(actingSellerId(req.user), storeId, query);
  }

  // ═══ SETTINGS ══════════════════════════════════════════════════════════════════════════════════
  @RequirePermission('pos.view')
  @Get('settings')
  settings(@Req() req: any, @Param('storeId') storeId: string) {
    return this.pos.getPosSettings(actingSellerId(req.user), storeId);
  }

  @RequirePermission('pos.settings.manage')
  @AuditStoreWrites('pos_settings', 'settings')
  @Patch('settings')
  updateSettings(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: UpdatePosSettingsDto) {
    return this.pos.updatePosSettings(actingSellerId(req.user), storeId, dto);
  }
}
