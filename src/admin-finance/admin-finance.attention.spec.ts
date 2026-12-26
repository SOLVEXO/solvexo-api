/* eslint-disable prettier/prettier */
import { AdminFinanceService } from './admin-finance.service';

const find = (rows: any[]) => ({ sort: () => ({ limit: () => ({ select: () => ({ lean: () => Promise.resolve(rows) }), lean: () => Promise.resolve(rows) }) }), select: () => ({ lean: () => Promise.resolve(rows) }) });

function setup() {
  const S1 = 'a'.repeat(24);
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
  const repos: any = {
    exchangeRateModel: { aggregate: jest.fn().mockResolvedValue([{ _id: 'PKR', ratePerUSD: 280 }]) },
    paymentTransactionModel: {
      find: jest.fn().mockReturnValue(find([{ _id: 't1', paymentType: 'safepay', amount: 2800, currency: 'PKR', checkoutId: 'c1', createdAt: hoursAgo(5), stuckAlertSentAt: new Date() }])),
      countDocuments: jest.fn().mockResolvedValue(1),
    },
    transactionFeeBillModel: {
      find: jest.fn().mockReturnValue(find([{ _id: 'b1', storeId: S1, periodKey: '2026-11', amountUSD: 10, taxAmountUSD: 1.5, status: 'payment_failed', createdAt: hoursAgo(24 * 20), retryCount: 3 }])),
      countDocuments: jest.fn().mockResolvedValue(1),
    },
    activityLogModel: {
      find: jest.fn().mockReturnValue(find([{ _id: 'l1', storeId: S1, description: 'refund failed', createdAt: new Date(), targetId: 't1' }])),
      countDocuments: jest.fn().mockResolvedValue(1),
    },
    sellerPlatformSubscriptionModel: {
      find: jest.fn().mockReturnValue(find([{ _id: 'p1', storeId: S1, status: 'past_due', amountUSD: 29, pastDueSince: hoursAgo(48) }])),
      countDocuments: jest.fn().mockResolvedValue(1),
    },
    checkoutModel: { find: jest.fn().mockReturnValue({ select: () => ({ lean: () => Promise.resolve([{ _id: 'c1', items: [{ storeId: S1 }] }]) }) }) },
    storeModel: { find: jest.fn().mockReturnValue({ select: () => ({ lean: () => Promise.resolve([{ _id: S1, name: 'Shop A' }]) }) }) },
  };
  const service = new AdminFinanceService({ repositories: repos } as any, { isConnected: false } as any, {} as any, {} as any, {} as any);
  return { service, repos };
}

describe('AdminFinanceService.getPaymentsNeedingAttention', () => {
  it('lists the four problem kinds in USD with store names', async () => {
    const { service } = setup();
    const { data } = await service.getPaymentsNeedingAttention();
    expect(data.currency).toBe('USD');
    expect(data.total).toBe(4);
    expect(data.stuckPayments.items[0]).toMatchObject({ storeName: 'Shop A', gateway: 'safepay', amountUSD: 10, sellerAlerted: true });
    expect(data.feeBills.items[0]).toMatchObject({ amountUSD: 11.5, status: 'payment_failed', retryCount: 3, daysOld: 20 });
    expect(data.failedRefunds.items[0]).toMatchObject({ storeName: 'Shop A', paymentId: 't1' });
    expect(data.plans.items[0]).toMatchObject({ status: 'past_due', amountUSD: 29, storeName: 'Shop A' });
  });

  it('only asks for gateway payments pending 1h-7d, unpaid bills, last-30-day refund failures and past_due/locked plans', async () => {
    const { service, repos } = setup();
    await service.getPaymentsNeedingAttention();
    const f = repos.paymentTransactionModel.find.mock.calls[0][0];
    expect(f.status).toBe('pending');
    expect(f.paymentType.$nin).toContain('cash_on_delivery');
    expect(f.createdAt.$lte.getTime()).toBeLessThan(f.createdAt.$gte.getTime() + 7 * 86_400_000);
    expect(repos.transactionFeeBillModel.find.mock.calls[0][0].status.$in).toEqual(['payment_failed', 'failed', 'awaiting_payment']);
    expect(repos.activityLogModel.find.mock.calls[0][0].action).toBe('gateway_refund_failed');
    expect(repos.sellerPlatformSubscriptionModel.find.mock.calls[0][0].status.$in).toEqual(['past_due', 'locked']);
  });
});
