import { AffiliateService } from './affiliate.service';
import { FakeModel, makeDb } from '../digital-access/testing/fake-db.kit-spec';

class ReferralModel extends FakeModel {
  unique = ['checkoutId', 'storeId'];
}

function setup() {
  const k = makeDb();
  const affiliates = new FakeModel({ isDelete: false, isActive: true, totalClicks: 0, totalConversions: 0, totalEarningsUSD: 0, totalPaidUSD: 0, commissionType: null, commissionValue: null });
  const programs = new FakeModel({});
  const referrals = new ReferralModel({ paidAt: null });
  Object.assign(k.db.repositories, { affiliateModel: affiliates, affiliateProgramModel: programs, affiliateReferralModel: referrals });
  k.storeModel.rows.push({ _id: 's1', sellerId: 'seller1', isDelete: false });
  affiliates.rows.push({ _id: 'a1', storeId: 's1', name: 'Sana', referralCode: 'CODE', isDelete: false, isActive: true, totalClicks: 0, totalConversions: 0, totalEarningsUSD: 0, totalPaidUSD: 0, commissionType: null, commissionValue: null, save: async () => undefined, toObject: () => ({}) });
  programs.rows.push({ storeId: 's1', isDelete: false, enabled: true, commissionType: 'percentage', commissionValue: 10 });
  const svc = new AffiliateService(k.db, { log: () => undefined } as any);
  return { ...k, affiliates, referrals, svc };
}

const order = (over: any = {}) => ({ _id: 'o1', currency: 'PKR', ratePerUSD: 280, sellerOrders: [{ storeId: 's1', subtotal: 2800, status: 'pending' }], ...over });

describe('affiliate commission', () => {
  it('is kept in USD at the order frozen rate', async () => {
    const s = setup();
    await s.svc.recordConversion('c1', 'CODE', [order()]);
    expect(s.referrals.rows[0].orderRevenueUSD).toBe(10);
    expect(s.referrals.rows[0].commissionUSD).toBe(1);
    expect(s.affiliates.rows[0].totalEarningsUSD).toBe(1);
  });

  it('is not counted without an exchange rate', async () => {
    const s = setup();
    await s.svc.recordConversion('c1', 'CODE', [order({ ratePerUSD: null })]);
    expect(s.referrals.rows.length).toBe(0);
  });

  it('is recorded once per checkout', async () => {
    const s = setup();
    await s.svc.recordConversion('c1', 'CODE', [order()]);
    await s.svc.recordConversion('c1', 'CODE', [order()]);
    expect(s.referrals.rows.length).toBe(1);
    expect(s.affiliates.rows[0].totalConversions).toBe(1);
  });

  it('is taken back when the order was cancelled, and is never paid', async () => {
    const s = setup();
    const o = order();
    s.orderModel.rows.push(o);
    await s.svc.recordConversion('c1', 'CODE', [o]);
    o.sellerOrders[0].status = 'cancelled';
    const r = await s.svc.payAffiliate('seller1', 's1', 'a1');
    expect(r.message).toBe('Nothing owed');
    expect(s.referrals.rows[0].status).toBe('reversed');
    expect(s.affiliates.rows[0].totalEarningsUSD).toBe(0);
  });

  it('is marked paid only once', async () => {
    const s = setup();
    const o = order();
    s.orderModel.rows.push(o);
    await s.svc.recordConversion('c1', 'CODE', [o]);
    await s.svc.payAffiliate('seller1', 's1', 'a1');
    const again = await s.svc.payAffiliate('seller1', 's1', 'a1');
    expect(again.message).toBe('Nothing owed');
    expect(s.affiliates.rows[0].totalPaidUSD).toBe(1);
  });
});
