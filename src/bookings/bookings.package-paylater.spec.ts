/* eslint-disable prettier/prettier */
import { BookingsService } from './bookings.service';

const STORE = 'store-1';
function setup(pkgOver: any = {}, svcOver: any = {}) {
  const pkg: any = { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', serviceId: 'sv1', sellerId: 'seller-1', storeId: STORE, name: '5 sessions', sessionsCount: 5, price: 20000, currency: 'PKR', validityDays: 90, status: 'active', paymentMode: null, ...pkgOver };
  const service: any = { _id: 'sv1', storeId: STORE, isDelete: false, paymentMode: 'online', ...svcOver };
  const rows: any[] = [];
  const calls = { charge: 0, connect: 0, ledger: 0, notify: [] as any[] };
  const purchaseModel: any = {
    create: async (d: any) => { const r = { _id: 'p' + (rows.length + 1), ...d }; rows.push(r); return r; },
    countDocuments: async (f: any) => rows.filter((r) => r.buyerId === f.buyerId && r.packageId === f.packageId && r.status === f.status).length,
    findOne: async (f: any) => rows.find((r) => r._id === f._id && r.storeId === f.storeId) ?? null,
    findOneAndUpdate: async (f: any, u: any) => { const r = rows.find((x) => x._id === f._id && x.storeId === f.storeId && x.status === f.status); if (!r) return null; Object.assign(r, u.$set); return r; },
  };
  const db: any = { repositories: {
    servicePackageModel: { findOne: async () => pkg, findById: () => ({ select: () => ({ lean: async () => pkg }) }) },
    bookableServiceModel: { findById: async () => service },
    storeModel: { findById: async () => ({ _id: STORE, sellerId: 'seller-1', isDelete: false, status: 'active' }), findOne: async () => ({ _id: STORE, sellerId: 'seller-1', isDelete: false, status: 'active' }) },
    userModel: { findById: () => ({ select: () => ({ lean: async () => ({ isGuest: false }) }) }) },
    packagePurchaseModel: purchaseModel,
  } };
  const gateway: any = { providerName: 'stripe', chargeOneTime: async () => { calls.charge++; return { success: true, providerChargeId: 'ch' }; } };
  const finance: any = { recordBookingRevenue: async () => { calls.ledger++; } };
  const notifications: any = { notify: async (n: any) => { calls.notify.push(n); } };
  const stripeConnect: any = { getEligibleConnectAccountForStore: async () => { calls.connect++; return null; } };
  const svc: any = new BookingsService(db, gateway, finance, notifications, stripeConnect, { cardApplicationFeeCents: async () => 0 } as any);
  return { svc, rows, calls };
}

describe('packages paid at the store', () => {
  it('a pay-later package is reserved with no card, no ledger entry, and its sessions stay locked', async () => {
    const { svc, rows, calls } = setup({ paymentMode: 'pay_later' });
    const r = await svc.purchasePackage('buyer-1', 'aaaaaaaaaaaaaaaaaaaaaaaa');
    expect(r.success).toBe(true);
    expect(rows[0].status).toBe('awaiting_payment');
    expect(rows[0].amountPaid).toBe(0);
    expect(rows[0].amountDue).toBe(20000);
    expect(calls.charge).toBe(0);
    expect(calls.connect).toBe(0);
    expect(calls.ledger).toBe(0);
    expect(calls.notify[0].recipientRole).toBe('seller');
  });
  it('a package with no setting follows a pay-at-appointment service', async () => {
    const { svc, rows } = setup({}, { paymentMode: 'pay_later' });
    await svc.purchasePackage('buyer-1', 'aaaaaaaaaaaaaaaaaaaaaaaa');
    expect(rows[0].status).toBe('awaiting_payment');
  });
  it('a card package still needs the seller card account', async () => {
    const { svc, calls } = setup({ paymentMode: 'online' });
    await expect(svc.purchasePackage('buyer-1', 'aaaaaaaaaaaaaaaaaaaaaaaa')).rejects.toThrow();
    expect(calls.charge).toBe(0);
  });
  it('the same buyer cannot stack more than two unpaid reservations', async () => {
    const { svc } = setup({ paymentMode: 'pay_later' });
    await svc.purchasePackage('buyer-1', 'aaaaaaaaaaaaaaaaaaaaaaaa');
    await svc.purchasePackage('buyer-1', 'aaaaaaaaaaaaaaaaaaaaaaaa');
    await expect(svc.purchasePackage('buyer-1', 'aaaaaaaaaaaaaaaaaaaaaaaa')).rejects.toThrow();
  });
  it('marking it paid unlocks it once, restarts the validity and tells the client', async () => {
    const { svc, rows, calls } = setup({ paymentMode: 'pay_later' });
    await svc.purchasePackage('buyer-1', 'aaaaaaaaaaaaaaaaaaaaaaaa');
    const r = await svc.markPackagePaid('seller-1', STORE, 'p1');
    expect(r.data.status).toBe('active');
    expect(rows[0].amountPaid).toBe(20000);
    expect(rows[0].amountDue).toBe(0);
    expect(calls.notify.some((n) => n.recipientRole === 'user')).toBe(true);
    await expect(svc.markPackagePaid('seller-1', STORE, 'p1')).rejects.toThrow();
  });
  it('a reservation can be cancelled, a paid one cannot', async () => {
    const { svc, rows } = setup({ paymentMode: 'pay_later' });
    await svc.purchasePackage('buyer-1', 'aaaaaaaaaaaaaaaaaaaaaaaa');
    await svc.markPackagePaid('seller-1', STORE, 'p1');
    await expect(svc.cancelPendingPackage('seller-1', STORE, 'p1')).rejects.toThrow();
    await svc.purchasePackage('buyer-2', 'aaaaaaaaaaaaaaaaaaaaaaaa');
    const c = await svc.cancelPendingPackage('seller-1', STORE, 'p2');
    expect(c.data.status).toBe('cancelled');
    expect(rows[1].status).toBe('cancelled');
  });
});
