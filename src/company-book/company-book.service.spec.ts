/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { model } from '../sales-ops/sales-ops.fakes.testspec';
import { CompanyBookService, bookActor, type BookActor } from './company-book.service';
import { BOOK_ACCOUNTS } from './company-book.rules';

const owner: BookActor = { adminId: 'a00000000000000000000001', owner: true, canManage: true, canView: true };
const finance: BookActor = { adminId: 'a00000000000000000000002', owner: false, canManage: true, canView: true };
const viewer: BookActor = { adminId: 'a00000000000000000000003', owner: false, canManage: false, canView: true };
const STORE = 'b00000000000000000000001';

function setup() {
  const m = {
    accounts: model([]), entries: model([]), settings: model([]), expenses: model([]), assets: model([]),
    payouts: model([{ _id: 'p1', partnerId: 'c00000000000000000000001', amountPKR: 10_000, whtPKR: 1_000, netPKR: 9_000, method: 'bank', paidAt: new Date('2026-11-05T07:00:00Z') }]),
    partners: model([{ _id: 'c00000000000000000000001', name: 'Ali Reseller' }]),
    runs: model([]), lines: model([]), advances: model([]),
    invoices: model([
      { _id: 'i1', storeId: STORE, invoiceNumber: 'INV-1', status: 'paid', amountUSD: 10, taxAmountUSD: 0, paidAt: new Date('2026-11-03T07:00:00Z'), isDelete: false },
      { _id: 'i0', storeId: STORE, status: 'paid', amountUSD: 99, paidAt: new Date('2026-06-03T07:00:00Z'), isDelete: false },
    ]),
    bills: model([]),
    rates: model([{ currency: 'PKR', isRejected: false, ratePerUSD: 280, effectiveFrom: new Date('2026-01-01') }]),
    stores: model([{ _id: STORE, name: 'Glow' }]),
    admins: model([]),
    subs: model([]),
  };
  const db: any = { repositories: {
    platformPlanInvoiceModel: m.invoices, transactionFeeBillModel: m.bills, exchangeRateModel: m.rates, storeModel: m.stores, adminModel: m.admins, sellerPlatformSubscriptionModel: m.subs,
  } };
  // Paid custom (services) invoices are read straight from their collection.
  (m.entries as any).db = { collection: () => ({ find: () => ({ toArray: async () => [] }), findOne: async () => null }) };
  const svc = new CompanyBookService(db, { uploadFile: jest.fn(async () => ({ url: 'https://cdn/bill.jpg' })) } as any,
    m.accounts as any, m.entries as any, m.settings as any, m.expenses as any, m.assets as any, m.payouts as any, m.partners as any, m.runs as any, m.lines as any, m.advances as any);
  svc.now = () => new Date('2026-11-29T07:00:00Z');
  return { svc, m };
}

describe('bookActor', () => {
  it('lets finance.view read and books.manage change', () => {
    expect(bookActor({ teamAdmin: true, permissions: ['finance.view'] })).toMatchObject({ canView: true, canManage: false });
    expect(bookActor({ teamAdmin: true, permissions: ['books.manage'] })).toMatchObject({ canView: true, canManage: true });
    expect(bookActor({ teamAdmin: false })).toMatchObject({ owner: true, canManage: true });
  });
});

describe('CompanyBookService', () => {
  it('sets up once with opening balances that always balance', async () => {
    const { svc, m } = setup();
    await expect(svc.setup(viewer, { goLiveDate: '2026-07-01' })).rejects.toBeInstanceOf(ForbiddenException);
    await svc.setup(owner, { goLiveDate: '2026-07-01', opening: [{ accountKey: 'bank', debitPKR: 500_000 }] });
    expect(m.accounts.rows.length).toBe(BOOK_ACCOUNTS.length);
    const tb: any = (await svc.trialBalanceReport(owner)).data;
    expect(tb.totals.balanced).toBe(true);
    expect(tb.rows.find((r: any) => r.key === 'retained_earnings').balanceMinor).toBe(50_000_000);
    await expect(svc.setup(owner, { goLiveDate: '2026-07-01' })).rejects.toThrow(/already set up/);
  });

  it('syncs payments since go-live once, and the customer ledger follows', async () => {
    const { svc, m } = setup();
    await svc.setup(owner, { goLiveDate: '2026-07-01' });
    const first: any = await svc.sync();
    expect(first.posted).toMatchObject({ subscriptionPayments: 2, partnerPayouts: 1 });
    await svc.sync();
    expect(m.entries.rows).toHaveLength(3);
    const customers: any[] = (await svc.customers(owner)).data;
    expect(customers).toEqual([expect.objectContaining({ storeId: STORE, name: 'Glow', billedMinor: 280_000, paidMinor: 280_000, balanceMinor: 0 })]);
    const pnl: any = (await svc.pnl(owner, '2026-07-01', '2026-11-30')).data;
    expect(pnl.netProfit.total).toBe(280_000 - 1_000_000);
    expect(pnl.buckets).toEqual(['2026-07', '2026-08', '2026-09', '2026-10', '2026-11']);
    const bs: any = (await svc.balanceSheetReport(owner)).data;
    expect(bs.totals.balanced).toBe(true);
  });

  it('records an expense, voids it with a reversal, and keeps the books balanced', async () => {
    const { svc, m } = setup();
    await svc.setup(owner, { goLiveDate: '2026-07-01' });
    await expect(svc.addExpense(viewer, { date: '2026-11-02', accountKey: 'rent', amountPKR: 60_000, paidFrom: 'bank' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.addExpense(finance, { date: '2026-11-02', accountKey: 'subscription_revenue', amountPKR: 1, paidFrom: 'bank' })).rejects.toThrow(/cannot be used here/);
    const x: any = (await svc.addExpense(finance, { date: '2026-11-02', accountKey: 'rent', amountPKR: 60_000, paidFrom: 'bank', vendor: 'Landlord' })).data;
    const ledger: any = (await svc.ledger(owner, 'rent')).data;
    expect(ledger.closingMinor).toBe(6_000_000);
    await svc.voidExpense(finance, x._id);
    expect((await svc.ledger(owner, 'rent')).data.closingMinor).toBe(0);
    expect(m.expenses.rows[0].voided).toBe(true);
    await expect(svc.voidExpense(finance, x._id)).rejects.toThrow(/Already voided/);
  });

  it('refuses manual entries in a locked month and dates late automatic ones into the next open month', async () => {
    const { svc, m } = setup();
    await svc.setup(owner, { goLiveDate: '2026-07-01' });
    await expect(svc.lock(owner, { lockedThrough: '2026-11' })).rejects.toThrow(/ended/);
    await svc.lock(finance, { lockedThrough: '2026-10' });
    await expect(svc.manualEntry(finance, { date: '2026-10-20', lines: [{ accountKey: 'bank', debitPKR: 10 }, { accountKey: 'owner_capital', creditPKR: 10 }] })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.manualEntry(finance, { date: '2026-11-20', lines: [{ accountKey: 'bank', debitPKR: 10 }, { accountKey: 'owner_capital', creditPKR: 5 }] })).rejects.toThrow(/Unbalanced/);
    await svc.manualEntry(finance, { date: '2026-11-20', lines: [{ accountKey: 'bank', debitPKR: 10 }, { accountKey: 'owner_capital', creditPKR: 10 }] });
    // A payout dated in October arrives after October was locked.
    m.payouts.rows[0].paidAt = new Date('2026-10-15T07:00:00Z');
    await svc.sync();
    const payout = m.entries.rows.find((e) => e.sourceType === 'partner_payout');
    expect(payout.originalDate).toEqual(new Date('2026-10-15T07:00:00Z'));
    expect(payout.date.toISOString()).toBe('2026-10-31T19:00:00.000Z');
    await expect(svc.lock(finance, { lockedThrough: '2026-09' })).rejects.toThrow(/Only the owner can reopen/);
  });

  it('buys an asset, depreciates ended months, and disposes of it', async () => {
    const { svc, m } = setup();
    await svc.setup(owner, { goLiveDate: '2026-07-01' });
    await expect(svc.addAsset(finance, { name: 'Laptop', purchaseDate: '2026-08-10', costPKR: 120_000, salvagePKR: 130_000, usefulLifeMonths: 24, paidFrom: 'bank' })).rejects.toThrow(/less than the cost/);
    const asset: any = (await svc.addAsset(finance, { name: 'Laptop', purchaseDate: '2026-08-10', costPKR: 120_000, usefulLifeMonths: 24, paidFrom: 'bank' })).data;
    await svc.sync();
    // Aug, Sep, Oct have ended (November has not).
    expect(m.entries.rows.filter((e) => e.sourceType === 'depreciation')).toHaveLength(3);
    const list: any[] = (await svc.listAssets(owner)).data;
    expect(list[0]).toMatchObject({ depreciatedPKR: 15_000, bookValuePKR: 105_000, monthlyDepreciationPKR: 5_000 });
    await svc.disposeAsset(finance, asset._id, { date: '2026-11-20', proceedsPKR: 100_000 });
    const tb: any = (await svc.trialBalanceReport(owner)).data;
    expect(tb.totals.balanced).toBe(true);
    expect(tb.rows.find((r: any) => r.key === 'fixed_assets').balanceMinor).toBe(0);
    expect(tb.rows.find((r: any) => r.key === 'other_expenses').balanceMinor).toBe(500_000);
  });

  it('moves money between accounts with a charge, and exports a CSV', async () => {
    const { svc } = setup();
    await svc.setup(owner, { goLiveDate: '2026-07-01' });
    await svc.sync();
    await svc.transfer(finance, { date: '2026-11-10', from: 'gateway_clearing', to: 'bank', amountPKR: 2_800, feePKR: 80 });
    expect((await svc.ledger(owner, 'gateway_clearing')).data.closingMinor).toBe(0);
    const csv = await svc.exportCsv(owner, 'trial-balance', {});
    expect(csv.csv).toContain('"Bank account"');
    expect(csv.filename).toMatch(/^solvexo-trial-balance-/);
    await expect(svc.exportCsv(owner, 'nope', {})).rejects.toThrow(/Unknown report/);
  });
});
