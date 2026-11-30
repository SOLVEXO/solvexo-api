import { isClaimableBuyerAccount } from './claimable-account.util';

const future = new Date(Date.now() + 60_000);
const past = new Date(Date.now() - 60_000);

describe('isClaimableBuyerAccount', () => {
  it('lets a sign-up take over a profile the seller typed in (no password, no provider)', () => {
    expect(isClaimableBuyerAccount({ isVerified: true })).toBe(true);
    expect(isClaimableBuyerAccount({ isVerified: true, password: '' })).toBe(true);
    expect(isClaimableBuyerAccount({ isVerified: false })).toBe(true);
  });
  it('lets an unfinished sign-up be started again only once its OTP has expired', () => {
    expect(isClaimableBuyerAccount({ isVerified: false, password: 'hash', otpExpiresAt: past })).toBe(true);
    expect(isClaimableBuyerAccount({ isVerified: false, password: 'hash', otpExpiresAt: null })).toBe(true);
  });
  it('never cuts off somebody who is mid sign-up (live OTP)', () => {
    expect(isClaimableBuyerAccount({ isVerified: false, password: 'hash', otpExpiresAt: future })).toBe(false);
  });
  it('never takes over a verified account that has a password or a social login', () => {
    expect(isClaimableBuyerAccount({ isVerified: true, password: 'hash' })).toBe(false);
    expect(isClaimableBuyerAccount({ isVerified: true, providerId: 'g-1' })).toBe(false);
    expect(isClaimableBuyerAccount({ isVerified: true, authProvider: 'google' })).toBe(false);
  });
  it('never takes over a guest session or a deleted account, or nothing', () => {
    expect(isClaimableBuyerAccount({ isVerified: false, isGuest: true })).toBe(false);
    expect(isClaimableBuyerAccount({ isVerified: false, isDelete: true })).toBe(false);
    expect(isClaimableBuyerAccount(null)).toBe(false);
  });
});
