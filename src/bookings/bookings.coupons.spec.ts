/* eslint-disable prettier/prettier */
import { BookingCouponsService } from './booking-coupons.service';
import { repeatDate } from './bookings.service';

const chain = (rows: any) => { const c: any = { select: () => c, sort: () => c, limit: () => c, lean: async () => rows, then: (res: any) => Promise.resolve(rows).then(res) }; return c; };

function make(found: any, modified = 1) {
  const calls: any[] = [];
  const model: any = { findOne: () => chain(found), findById: () => chain(found), updateOne: async (f: any, u: any) => { calls.push([f, u]); return { modifiedCount: modified, matchedCount: modified }; } };
  const svc: any = new (BookingCouponsService as any)({ repositories: {} }, model);
  return { svc, calls };
}
const coupon = (o: any = {}) => ({ _id: 'c1', code: 'SAVE10', kind: 'percent', value: 10, status: 'active', isDelete: false, serviceIds: [], minPrice: 0, maxUses: 0, usedCount: 0, ...o });

describe('booking coupons service', () => {
  it('preview says what a code takes off, and a bad code is an answer', async () => {
    expect(await make(coupon()).svc.preview('s', 'save-10', 'svc', 1000)).toEqual({ discount: 100, code: 'SAVE10' });
    expect(await make(null).svc.preview('s', 'nope', 'svc', 1000)).toEqual({ error: 'That code is not valid.' });
    expect(await make(coupon({ status: 'inactive' })).svc.preview('s', 'save10', 'svc', 1000)).toEqual({ error: 'This code is not active.' });
    expect(await make(null).svc.preview('s', '', 'svc', 1000)).toBe(null);
  });
  it('redeem counts a use, and a certificate spends its balance atomically', async () => {
    const a = make(coupon({ maxUses: 5 }));
    const r = await a.svc.redeem('s', 'SAVE10', 'svc', 500);
    expect(r).toEqual({ couponId: 'c1', couponCode: 'SAVE10', couponDiscount: 50 });
    expect(a.calls[0][0].usedCount).toEqual({ $lt: 5 });
    const b = make(coupon({ kind: 'certificate', value: 300, balance: 300 }));
    const rb = await b.svc.redeem('s', 'SAVE10', 'svc', 200);
    expect(rb?.couponDiscount).toBe(200);
    expect(b.calls[0][0].balance).toEqual({ $gte: 200 });
    expect(b.calls[0][1].$inc.balance).toBe(-200);
  });
  it('redeem fails when someone else used the last use first', async () => {
    await expect(make(coupon({ maxUses: 1 }), 0).svc.redeem('s', 'SAVE10', 'svc', 500)).rejects.toThrow('just used up');
  });
  it('release gives a certificate its money back', async () => {
    const { svc, calls } = make({ kind: 'certificate' });
    await svc.release({ couponId: 'c1', couponDiscount: 120 });
    expect(calls[0][1].$inc).toEqual({ usedCount: -1, balance: 120 });
    const p = make({ kind: 'percent' });
    await p.svc.release({ couponId: 'c1', couponDiscount: 10 });
    expect(p.calls[0][1].$inc).toEqual({ usedCount: -1 });
    const none = make({ kind: 'percent' });
    await none.svc.release({ couponId: null, couponDiscount: 0 });
    expect(none.calls.length).toBe(0);
  });
});

describe('repeat dates', () => {
  const base = new Date('2026-01-31T00:00:00Z');
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  it('weekly, every two weeks, monthly (short months use their last day)', () => {
    expect(iso(repeatDate(base, 1))).toBe('2026-02-07');
    expect(iso(repeatDate(base, 2, 'biweek'))).toBe('2026-02-28');
    expect(iso(repeatDate(base, 1, 'month'))).toBe('2026-02-28');
    expect(iso(repeatDate(base, 2, 'month'))).toBe('2026-03-31');
    expect(iso(repeatDate(new Date('2026-03-15T00:00:00Z'), 10, 'month'))).toBe('2027-01-15');
  });
});
