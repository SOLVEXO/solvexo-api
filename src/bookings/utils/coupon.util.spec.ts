/* eslint-disable prettier/prettier */
import { couponDiscount, couponProblem, generateCertificateCode, normalizeCouponCode } from './coupon.util';

const base: any = { kind: 'percent', value: 10, status: 'active' };

describe('booking coupons', () => {
  it('normalises codes', () => {
    expect(normalizeCouponCode(' summer-10 ')).toBe('SUMMER10');
    expect(normalizeCouponCode(null)).toBe('');
  });
  it('percent, fixed and certificate discounts never exceed the price', () => {
    expect(couponDiscount(base, 1000)).toBe(100);
    expect(couponDiscount({ ...base, kind: 'percent', value: 150 }, 200)).toBe(200);
    expect(couponDiscount({ kind: 'fixed', value: 500 }, 300)).toBe(300);
    expect(couponDiscount({ kind: 'certificate', value: 1000, balance: 250 }, 300)).toBe(250);
    expect(couponDiscount({ kind: 'certificate', value: 1000, balance: 250 }, 100)).toBe(100);
  });
  it('explains why a code cannot be used', () => {
    const ctx = { serviceId: 's1', price: 500, now: new Date('2026-06-01T00:00:00Z') };
    expect(couponProblem(base, ctx)).toBe(null);
    expect(couponProblem({ ...base, status: 'inactive' }, ctx)).toContain('not active');
    expect(couponProblem({ ...base, startsAt: new Date('2026-07-01') }, ctx)).toContain('not valid yet');
    expect(couponProblem({ ...base, endsAt: new Date('2026-05-01') }, ctx)).toContain('expired');
    expect(couponProblem({ ...base, serviceIds: ['s2'] }, ctx)).toContain('does not apply');
    expect(couponProblem({ ...base, minPrice: 900 }, ctx)).toContain('at least 900');
    expect(couponProblem({ ...base, maxUses: 2, usedCount: 2 }, ctx)).toContain('used up');
    expect(couponProblem({ kind: 'certificate', value: 100, balance: 0 }, ctx)).toContain('no balance');
  });
  it('makes readable certificate codes', () => {
    const c = generateCertificateCode();
    expect(c).toMatch(/^GC[A-Z2-9]{8}$/);
    expect(generateCertificateCode()).not.toBe(c);
  });
});
