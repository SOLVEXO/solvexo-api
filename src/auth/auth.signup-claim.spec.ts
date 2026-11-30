/* eslint-disable prettier/prettier */
/**
 * Buyer sign-up for an email that already has a row in this store: a profile the seller typed in, or an unfinished
 * sign-up, is taken over once the OTP is confirmed; a real account is still refused.
 */
import { AuthService } from './auth.service';

function makeService(existing: any) {
  const userModel = { findOne: jest.fn().mockResolvedValue(existing) };
  const svc: any = Object.assign(Object.create(AuthService.prototype), {
    databaseService: { repositories: { userModel, storeModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 's1' }) }) }) } } },
    sendOtpMail: jest.fn().mockResolvedValue(undefined),
  });
  return { svc, userModel };
}
const dto = { name: 'New Name', email: 'Pat@X.com', password: 'secret123', role: 'user', storeId: 's1' } as any;
const row = (over: any = {}) => ({ _id: 'u1', email: 'pat@x.com', name: 'Pat', isVerified: true, save: jest.fn().mockResolvedValue(undefined), ...over });

describe('AuthService.signup on an email that already exists in the store', () => {
  it('lets the person claim a profile the seller typed in: new password, fresh OTP, not verified until they enter it', async () => {
    const existing = row();
    const { svc } = makeService(existing);
    const res = await svc.signup(dto);
    expect(res).toMatchObject({ success: true, data: { userId: 'u1' } });
    expect(existing.isVerified).toBe(false);
    expect(existing.password).toMatch(/^\$2[aby]\$/);
    expect(existing.otp).toBeTruthy();
    expect(existing.otpExpiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(existing.name).toBe('New Name');
    expect(existing.save).toHaveBeenCalledTimes(1);
    expect(svc.sendOtpMail).toHaveBeenCalledWith('pat@x.com', existing.otp, 'user', 's1');
  });

  it('lets an unfinished sign-up be started again once its OTP has expired', async () => {
    const existing = row({ isVerified: false, password: 'old-hash', otpExpiresAt: new Date(Date.now() - 1000) });
    const { svc } = makeService(existing);
    await svc.signup(dto);
    expect(existing.password).not.toBe('old-hash');
    expect(svc.sendOtpMail).toHaveBeenCalled();
  });

  it('does not cut off somebody who is still mid sign-up (live OTP)', async () => {
    const existing = row({ isVerified: false, password: 'old-hash', otpExpiresAt: new Date(Date.now() + 60_000) });
    const { svc } = makeService(existing);
    await expect(svc.signup(dto)).rejects.toThrow('User already exists');
    expect(existing.password).toBe('old-hash');
    expect(svc.sendOtpMail).not.toHaveBeenCalled();
  });

  it('still refuses a verified account that has a password', async () => {
    const existing = row({ password: 'hash' });
    const { svc } = makeService(existing);
    await expect(svc.signup(dto)).rejects.toThrow('User already exists');
    expect(existing.save).not.toHaveBeenCalled();
    expect(svc.sendOtpMail).not.toHaveBeenCalled();
  });

  it('still refuses a Google / Facebook account', async () => {
    const existing = row({ providerId: 'g-1', authProvider: 'google' });
    const { svc } = makeService(existing);
    await expect(svc.signup(dto)).rejects.toThrow('User already exists');
    expect(existing.save).not.toHaveBeenCalled();
  });
});
