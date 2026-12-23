/* eslint-disable prettier/prettier */
import { isShareToken, newShareToken, planShares, remainingToShare, splitEqually } from './share-split.util';

describe('share split', () => {
  it('splits in cents and always adds up', () => {
    expect(splitEqually(100, 3)).toEqual([33.34, 33.33, 33.33]);
    expect(Math.round(splitEqually(100, 3).reduce((s, a) => s + a, 0) * 100)).toBe(10000);
    expect(splitEqually(90, 3)).toEqual([30, 30, 30]);
  });
  it('remaining = balance minus open requests', () => {
    expect(remainingToShare(300, [{ status: 'awaiting', amount: 100 }, { status: 'paid', amount: 50 }, { status: 'void', amount: 70 }])).toBe(200);
    expect(remainingToShare(100, [{ status: 'submitted', amount: 150 }])).toBe(0);
  });
  it('plans equal shares when no amount is given', () => {
    const r = planShares([{ name: 'A' }, { name: 'B' }, {}], 300, 0);
    expect(r.map((x) => x.amount)).toEqual([100, 100, 100]);
    expect(r[2].payerName).toBe('Person 3');
  });
  it('plans typed amounts and refuses more than what is left', () => {
    expect(planShares([{ amount: 50 }, { amount: 25 }], 100, 0).map((x) => x.amount)).toEqual([50, 25]);
    expect(() => planShares([{ amount: 80 }, { amount: 30 }], 100, 0)).toThrow('more than');
  });
  it('refuses mixed, zero, empty and too many', () => {
    expect(() => planShares([{ amount: 10 }, {}], 100, 0)).toThrow('every person');
    expect(() => planShares([{ amount: 0 }], 100, 0)).toThrow('more than zero');
    expect(() => planShares([], 100, 0)).toThrow('at least one');
    expect(() => planShares([{}], 0, 0)).toThrow('nothing left');
    expect(() => planShares(Array.from({ length: 5 }, () => ({})), 100, 18)).toThrow('at most 20');
  });
  it('lowercases e-mails and makes valid tokens', () => {
    expect(planShares([{ email: ' A@B.COM ' }], 10, 0)[0].payerEmail).toBe('a@b.com');
    expect(isShareToken(newShareToken())).toBe(true);
    expect(isShareToken('share_xyz')).toBe(false);
  });
});
