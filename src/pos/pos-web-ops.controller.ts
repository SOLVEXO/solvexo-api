/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Param, Patch, Post, Put, Query, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuditStoreWrites } from '@/activity-log/audit-store-writes';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { FeatureFlagGuard } from '../admin-config/guards/feature-flag.guard';
import { RequireFeature } from '../admin-config/decorators/require-feature.decorator';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor';
import { PosPlanGuard } from './guards/pos-plan.guard';
import { asOwner, ownerOnly } from './pos-web-actor.util';
import { PosCashService } from './pos-cash.service';
import { PosTeamService } from './pos-team.service';
import { PosCustomersService } from './pos-customers.service';
import { PosCatalogAdminService } from './pos-catalog-admin.service';
import { PosPermissionsStoreService } from './pos-permissions-store.service';
import { PosInventoryService } from './pos-inventory.service';

/**
 * Second half of the WEB POS back office (`api/pos-web/:storeId/...`, same guards and rules as PosWebController — read its header): cash and expenses,
 * attendance and roster, customers with store credit and loyalty, the catalog settings of the till (modifiers, price books), and the till's permission matrix.
 *
 * Every handler gives the till service an OWNER copy of the request (`asOwner`), so the till's own permission matrix and approval limits treat the dashboard
 * user as the owner; what a STAFF member may do is decided by the `pos.*` key on the route. The two settings that decide who may do what in the till
 * (the permission matrix and the approval limits) are changed by the owner only (`ownerOnly`).
 */
@ApiTags('POS web')
@ApiBearerAuth()
@UseGuards(FeatureFlagGuard, JwtAuthGuard, RolesGuard, PermissionsGuard, PosPlanGuard)
@RequireFeature('posMode')
@Roles('seller', 'staff')
@Controller('api/pos-web/:storeId')
export class PosWebOpsController {
  constructor(
    private readonly cash: PosCashService,
    private readonly team: PosTeamService,
    private readonly customers: PosCustomersService,
    private readonly catalog: PosCatalogAdminService,
    private readonly matrix: PosPermissionsStoreService,
    private readonly posInv: PosInventoryService,
  ) {}

  // ═══ CASH & EXPENSES ═══════════════════════════════════════════════════════════════════════════
  @RequirePermission('pos.reports.view')
  @Get('cash/config')
  cashConfig(@Req() req: any, @Param('storeId') s: string) { return this.cash.config(asOwner(req), s, {}); }

  @RequirePermission('pos.reports.view')
  @Get('cash/daybook')
  daybook(@Req() req: any, @Param('storeId') s: string, @Query() q: any) { return this.cash.daybook(asOwner(req), s, q, {}); }

  @RequirePermission('pos.reports.view')
  @Get('cash/expenses')
  expenses(@Req() req: any, @Param('storeId') s: string, @Query() q: any) { return this.cash.expenses(asOwner(req), s, q, {}); }

  @RequirePermission('pos.reports.view')
  @Get('cash/expenses/:id/receipt')
  expenseReceipt(@Req() req: any, @Param('storeId') s: string, @Param('id') id: string) { return this.cash.receiptLink(asOwner(req), s, id, {}); }

  @RequirePermission('pos.cash.manage')
  @AuditStoreWrites('pos_expense', 'finance')
  @UseInterceptors(IdempotencyInterceptor)
  @Post('cash/expenses')
  recordExpense(@Req() req: any, @Param('storeId') s: string, @Body() body: any) { return this.cash.expense(asOwner(req), s, body, {}); }

  @RequirePermission('pos.cash.manage')
  @AuditStoreWrites('pos_expense', 'finance')
  @UseInterceptors(IdempotencyInterceptor)
  @Post('cash/expenses/:id/decision')
  decideExpense(@Req() req: any, @Param('storeId') s: string, @Param('id') id: string, @Body() body: any) { return this.cash.expenseDecide(asOwner(req), s, id, body, {}); }

  // ═══ ATTENDANCE & ROSTER ═══════════════════════════════════════════════════════════════════════
  @RequirePermission('pos.reports.view')
  @Get('team/records')
  records(@Req() req: any, @Param('storeId') s: string, @Query() q: any) { return this.team.records(asOwner(req), s, q, {}); }

  @RequirePermission('pos.reports.view')
  @Get('team/records/:employeeId/:recordId')
  recordDetail(@Req() req: any, @Param('storeId') s: string, @Param('employeeId') e: string, @Param('recordId') r: string) { return this.team.recordDetail(asOwner(req), s, e, r, {}); }

  @RequirePermission('pos.reports.view')
  @Get('team/anomalies')
  anomalies(@Req() req: any, @Param('storeId') s: string) { return this.team.anomalies(asOwner(req), s, {}); }

  @RequirePermission('pos.team.manage')
  @AuditStoreWrites('pos_attendance', 'security')
  @Post('team/anomalies/ack')
  ack(@Req() req: any, @Param('storeId') s: string, @Body() body: any) { return this.team.ack(asOwner(req), s, body, {}); }

  @RequirePermission('pos.team.manage')
  @AuditStoreWrites('pos_attendance', 'security')
  @Post('team/corrections')
  correct(@Req() req: any, @Param('storeId') s: string, @Body() body: any) { return this.team.correct(asOwner(req), s, body, {}); }

  @RequirePermission('pos.reports.view')
  @Get('team/report')
  teamReport(@Req() req: any, @Param('storeId') s: string, @Query() q: any) { return this.team.report(asOwner(req), s, q, {}); }

  @RequirePermission('pos.view')
  @Get('team/roster')
  roster(@Req() req: any, @Param('storeId') s: string, @Query() q: any) { return this.team.rosterList(asOwner(req), s, q, {}); }

  @RequirePermission('pos.team.manage')
  @AuditStoreWrites('pos_roster', 'settings')
  @Post('team/roster')
  rosterCreate(@Req() req: any, @Param('storeId') s: string, @Body() body: any) { return this.team.rosterCreate(asOwner(req), s, body, {}); }

  @RequirePermission('pos.team.manage')
  @AuditStoreWrites('pos_roster', 'settings')
  @Patch('team/roster/:id')
  rosterUpdate(@Req() req: any, @Param('storeId') s: string, @Param('id') id: string, @Body() body: any) { return this.team.rosterUpdate(asOwner(req), s, id, body, {}); }

  @RequirePermission('pos.team.manage')
  @AuditStoreWrites('pos_roster', 'settings')
  @Post('team/roster/:id/cancel')
  rosterCancel(@Req() req: any, @Param('storeId') s: string, @Param('id') id: string) { return this.team.rosterCancel(asOwner(req), s, id, {}); }

  // ═══ CUSTOMERS, STORE CREDIT, LOYALTY ══════════════════════════════════════════════════════════
  @RequirePermission('pos.view')
  @Get('customer-config')
  customerConfig(@Req() req: any, @Param('storeId') s: string) { return this.customers.config(asOwner(req), s, {}); }

  @RequirePermission('pos.settings.manage')
  @AuditStoreWrites('pos_loyalty', 'loyalty')
  @Patch('customer-config/loyalty')
  setLoyalty(@Req() req: any, @Param('storeId') s: string, @Body() body: any) { return this.customers.setLoyaltyConfig(asOwner(req), s, body, {}); }

  @RequirePermission('pos.view')
  @Get('customers')
  searchCustomers(@Req() req: any, @Param('storeId') s: string, @Query('q') q: string) { return this.customers.search(asOwner(req), s, q, {}); }

  @RequirePermission('pos.sales.manage')
  @AuditStoreWrites('pos_customer', 'customers')
  @UseInterceptors(IdempotencyInterceptor)
  @Post('customers')
  createCustomer(@Req() req: any, @Param('storeId') s: string, @Body() body: any) { return this.customers.create(asOwner(req), s, body, {}); }

  @RequirePermission('pos.view')
  @Get('customers/:id/profile')
  customerProfile(@Req() req: any, @Param('storeId') s: string, @Param('id') id: string) { return this.customers.profile(asOwner(req), s, id, {}); }

  @RequirePermission('pos.sales.manage')
  @Get('customers/:id/credit')
  customerCredit(@Req() req: any, @Param('storeId') s: string, @Param('id') id: string, @Query() q: any) { return this.customers.creditLedger(asOwner(req), s, id, q, {}); }

  @RequirePermission('pos.sales.manage')
  @AuditStoreWrites('pos_customer', 'customers')
  @Patch('customers/:id')
  updateCustomer(@Req() req: any, @Param('storeId') s: string, @Param('id') id: string, @Body() body: any) { return this.customers.update(asOwner(req), s, id, body, {}); }

  /** Money: a staff member needs the same key as for refunds. */
  @RequirePermission('pos.refund')
  @AuditStoreWrites('pos_store_credit', 'finance')
  @UseInterceptors(IdempotencyInterceptor)
  @Post('customers/:id/credit-adjust')
  creditAdjust(@Req() req: any, @Param('storeId') s: string, @Param('id') id: string, @Body() body: any) { return this.customers.creditAdjust(asOwner(req), s, id, body, {}); }

  // ═══ CATALOG SETTINGS OF THE TILL: modifiers, price books ═════════════════════════════════════
  @RequirePermission('pos.view')
  @Get('catalog/modifiers')
  modifiers(@Req() req: any, @Param('storeId') s: string, @Query() q: any) { return this.catalog.modifierGroups(asOwner(req), s, { ...q, all: 'true' }, {}); }

  @RequirePermission('pos.settings.manage')
  @AuditStoreWrites('pos_modifier_group', 'products')
  @Post('catalog/modifiers')
  modifierCreate(@Req() req: any, @Param('storeId') s: string, @Body() body: any) { return this.catalog.modifierCreate(asOwner(req), s, body, {}); }

  @RequirePermission('pos.settings.manage')
  @AuditStoreWrites('pos_modifier_group', 'products')
  @Patch('catalog/modifiers/:id')
  modifierUpdate(@Req() req: any, @Param('storeId') s: string, @Param('id') id: string, @Body() body: any) { return this.catalog.modifierUpdate(asOwner(req), s, id, body, {}); }

  @RequirePermission('pos.view')
  @Get('catalog/price-books')
  priceBooks(@Req() req: any, @Param('storeId') s: string) { return this.catalog.priceBooks(asOwner(req), s, {}); }

  @RequirePermission('pos.settings.manage')
  @AuditStoreWrites('pos_price_book', 'products')
  @Post('catalog/price-books')
  priceBookCreate(@Req() req: any, @Param('storeId') s: string, @Body() body: any) { return this.catalog.priceBookCreate(asOwner(req), s, body, {}); }

  // static segment before `price-books/:id`
  @RequirePermission('pos.settings.manage')
  @AuditStoreWrites('pos_price_book', 'products')
  @Post('catalog/price-books/customers/:customerId')
  assignBook(@Req() req: any, @Param('storeId') s: string, @Param('customerId') c: string, @Body() body: any) { return this.catalog.assignBook(asOwner(req), s, c, body, {}); }

  @RequirePermission('pos.settings.manage')
  @AuditStoreWrites('pos_price_book', 'products')
  @Patch('catalog/price-books/:id')
  priceBookUpdate(@Req() req: any, @Param('storeId') s: string, @Param('id') id: string, @Body() body: any) { return this.catalog.priceBookUpdate(asOwner(req), s, id, body, {}); }

  // ═══ WHO MAY DO WHAT IN THE TILL (owner changes it, staff with pos.settings.manage can read) ═══
  @RequirePermission('pos.settings.manage')
  @Get('permissions')
  permissions(@Req() req: any, @Param('storeId') s: string) { return this.matrix.get(asOwner(req), s, {}); }

  @RequirePermission('pos.settings.manage')
  @AuditStoreWrites('pos_permissions', 'security')
  @Put('permissions')
  setPermissions(@Req() req: any, @Param('storeId') s: string, @Body() body: any) { ownerOnly(req); return this.matrix.update(asOwner(req), s, body, {}); }

  @RequirePermission('pos.settings.manage')
  @AuditStoreWrites('pos_permissions', 'security')
  @Post('permissions/preset')
  applyPreset(@Req() req: any, @Param('storeId') s: string, @Body() body: any) { ownerOnly(req); return this.matrix.applyPreset(asOwner(req), s, body, {}); }

  @RequirePermission('pos.settings.manage')
  @AuditStoreWrites('pos_permissions', 'security')
  @Post('permissions/reset')
  resetPermissions(@Req() req: any, @Param('storeId') s: string, @Body() body: any) { ownerOnly(req); return this.matrix.reset(asOwner(req), s, body, {}); }

  @RequirePermission('pos.settings.manage')
  @Get('approval-limits')
  limits(@Req() req: any, @Param('storeId') s: string) { return this.posInv.limits(asOwner(req), s, {}); }

  @RequirePermission('pos.settings.manage')
  @AuditStoreWrites('pos_approval_limits', 'security')
  @Put('approval-limits')
  setLimits(@Req() req: any, @Param('storeId') s: string, @Body() body: Record<string, number>) { ownerOnly(req); return this.posInv.setLimits(asOwner(req), s, body, {}); }
}
