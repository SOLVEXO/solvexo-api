/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Param, Patch, Post, Put, Query, Req, Res, UseGuards, UsePipes, ValidationPipe } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { CompanyBookService, bookActor } from './company-book.service';
import { AccountDto, AssetDto, DisposeDto, EditAccountDto, ExpenseDto, JournalDto, LockDto, ReverseDto, SetupDto, TransferDto } from './company-book.dto';

/**
 * Super Admin → Company books: Solvexo's own double-entry books (PKR).
 * Reading: `finance.view` or `books.manage`. Changing (expenses, assets, journal entries, setup, sync): `books.manage`.
 * The owner can do everything; reopening a locked month is the owner's alone (checked in the service).
 */
@ApiTags('Admin Company Books')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('admin')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@RequirePermission('finance.view', 'books.manage')
@Controller('api/admin/books')
export class CompanyBookController {
  constructor(private readonly books: CompanyBookService) {}

  @Get('settings') settings(@Req() req: any) { return this.books.settings(bookActor(req.user)); }
  @Get('accounts') accounts(@Req() req: any) { return this.books.listAccounts(bookActor(req.user)); }
  @Get('journal') journal(@Req() req: any, @Query() q: any) { return this.books.journal(bookActor(req.user), { from: q.from, to: q.to, sourceType: q.sourceType, page: Number(q.page) || 1 }); }
  @Get('ledger/:accountKey') ledger(@Req() req: any, @Param('accountKey') key: string, @Query('from') from?: string, @Query('to') to?: string) { return this.books.ledger(bookActor(req.user), key, from, to); }
  @Get('reports/trial-balance') tb(@Req() req: any, @Query('asOf') asOf?: string) { return this.books.trialBalanceReport(bookActor(req.user), asOf); }
  @Get('reports/pnl') pnl(@Req() req: any, @Query('from') from = '', @Query('to') to = '') { return this.books.pnl(bookActor(req.user), from, to); }
  @Get('reports/balance-sheet') bs(@Req() req: any, @Query('asOf') asOf?: string) { return this.books.balanceSheetReport(bookActor(req.user), asOf); }
  @Get('reports/customers') customers(@Req() req: any) { return this.books.customers(bookActor(req.user)); }
  @Get('reports/customers/:storeId') customer(@Req() req: any, @Param('storeId') storeId: string) { return this.books.customerLedger(bookActor(req.user), storeId); }
  @Get('reports/payouts') payouts(@Req() req: any, @Query('from') from?: string, @Query('to') to?: string) { return this.books.payouts(bookActor(req.user), from, to); }
  @Get('reports/subscribers') subscribers(@Req() req: any, @Query('month') month?: string) { return this.books.subscribers(bookActor(req.user), month); }
  @Get('export/:report')
  async export(@Req() req: any, @Param('report') report: string, @Query() q: any, @Res() res: any) {
    const { csv, filename } = await this.books.exportCsv(bookActor(req.user), report, { from: q.from, to: q.to, asOf: q.asOf, account: q.account });
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}"`, 'Cache-Control': 'no-store' });
    res.send(csv);
  }
  @Get('expenses') expenses(@Req() req: any, @Query('month') month?: string) { return this.books.listExpenses(bookActor(req.user), month); }
  @Get('assets') assets(@Req() req: any) { return this.books.listAssets(bookActor(req.user)); }

  @RequirePermission('books.manage') @Post('setup') setup(@Req() req: any, @Body() dto: SetupDto) { return this.books.setup(bookActor(req.user), dto); }
  @RequirePermission('books.manage') @Post('sync') sync(@Req() req: any) { return this.books.syncNow(bookActor(req.user)); }
  @RequirePermission('books.manage') @Put('lock') lock(@Req() req: any, @Body() dto: LockDto) { return this.books.lock(bookActor(req.user), dto); }
  @RequirePermission('books.manage') @Post('accounts') addAccount(@Req() req: any, @Body() dto: AccountDto) { return this.books.addAccount(bookActor(req.user), dto); }
  @RequirePermission('books.manage') @Patch('accounts/:key') editAccount(@Req() req: any, @Param('key') key: string, @Body() dto: EditAccountDto) { return this.books.editAccount(bookActor(req.user), key, dto); }
  @RequirePermission('books.manage') @Post('journal') manual(@Req() req: any, @Body() dto: JournalDto) { return this.books.manualEntry(bookActor(req.user), dto); }
  @RequirePermission('books.manage') @Post('journal/:id/reverse') reverse(@Req() req: any, @Param('id') id: string, @Body() dto: ReverseDto) { return this.books.reverse(bookActor(req.user), id, dto.reason); }
  @RequirePermission('books.manage') @Post('expenses') addExpense(@Req() req: any, @Body() dto: ExpenseDto) { return this.books.addExpense(bookActor(req.user), dto); }
  @RequirePermission('books.manage') @Post('expenses/:id/void') voidExpense(@Req() req: any, @Param('id') id: string, @Body() dto: ReverseDto) { return this.books.voidExpense(bookActor(req.user), id, dto.reason); }
  @RequirePermission('books.manage') @Post('transfers') transfer(@Req() req: any, @Body() dto: TransferDto) { return this.books.transfer(bookActor(req.user), dto); }
  @RequirePermission('books.manage') @Post('assets') addAsset(@Req() req: any, @Body() dto: AssetDto) { return this.books.addAsset(bookActor(req.user), dto); }
  @RequirePermission('books.manage') @Post('assets/:id/dispose') dispose(@Req() req: any, @Param('id') id: string, @Body() dto: DisposeDto) { return this.books.disposeAsset(bookActor(req.user), id, dto); }
}
