import { AuthService } from './auth.service';

/**
 * Covers the per-store buyer identity behavior: email uniqueness/lookup is
 * scoped to {storeId, email}, not email alone (see User.storeId's schema
 * comment and AuthService.emailScope). Uses an in-memory fake Mongoose
 * model — documents are live object references (not copies), so the
 * mutate-fields-then-`.save()` pattern used throughout auth.service.ts
 * (resendOtp/verifyOtp/forgotPassword/resetPassword) behaves the same way
 * a real Mongoose document would, without touching a real database.
 */
function makeFakeModel(seedDocs: any[] = []) {
  const docs: any[] = [...seedDocs];
  let nextId = docs.length + 1;

  function matches(doc: any, query: Record<string, unknown>) {
    return Object.entries(query).every(([key, value]) => {
      if (key === '_id') return String(doc._id) === String(value);
      const docValue = doc[key] ?? null;
      const queryValue = value ?? null;
      return docValue === queryValue;
    });
  }

  function FakeModel(this: any, data: any) {
    Object.assign(this, data);
    this._id = `id-${nextId++}`;
    this.save = jest.fn(async () => {
      if (!docs.includes(this)) docs.push(this);
      return this;
    });
  }

  (FakeModel as any).findOne = jest.fn((query: Record<string, unknown> = {}) => {
    const found = docs.find((d) => matches(d, query)) ?? null;
    return {
      // supports plain `await findOne(...)` (auth.service) and the
      // `.select().lean()` chain (assertValidStoreId's storeModel lookup).
      then: (resolve: any) => resolve(found),
      select: () => ({ lean: async () => found }),
    };
  });

  // Store lookups by id (signup resolves the store's settings): same await / .select().lean() shapes as findOne.
  (FakeModel as any).findById = jest.fn((id: unknown) => {
    const found = docs.find((d) => d._id === id) ?? null;
    return {
      then: (resolve: any) => resolve(found),
      select: () => ({ lean: async () => found }),
    };
  });

  // Minimal support for the atomic OTP-attempt helper (common/otp.util.ts):
  // only `$inc` / `$set` on a single `_id` match.
  function applyUpdate(doc: any, update: any) {
    for (const [k, v] of Object.entries(update.$inc ?? {})) doc[k] = (doc[k] ?? 0) + (v as number);
    Object.assign(doc, update.$set ?? {});
  }
  (FakeModel as any).findOneAndUpdate = jest.fn((query: Record<string, unknown>, update: any) => {
    const found = docs.find((d) => matches(d, query)) ?? null;
    if (found) applyUpdate(found, update);
    return { select: () => ({ lean: async () => found }) };
  });
  (FakeModel as any).findByIdAndUpdate = jest.fn(async (id: unknown, update: any) => {
    const found = docs.find((d) => String(d._id) === String(id)) ?? null;
    if (found) applyUpdate(found, update);
    return found;
  });
  (FakeModel as any).updateOne = jest.fn(async (query: Record<string, unknown>, update: any) => {
    const found = docs.find((d) => matches(d, query));
    if (found) applyUpdate(found, update);
    return { modifiedCount: found ? 1 : 0 };
  });

  return { model: FakeModel as any, docs };
}

function makeService({ storeIds = ['storeA', 'storeB'] } = {}) {
  const { model: userModel, docs: userDocs } = makeFakeModel();
  const { model: storeModel } = makeFakeModel(storeIds.map((id) => ({ _id: id, isDelete: false })));

  const databaseService = {
    repositories: {
      userModel,
      sellerModel: makeFakeModel().model,
      adminModel: makeFakeModel().model,
      storeModel,
    },
  };

  const otpService = { sendOtp: jest.fn().mockResolvedValue(undefined) };
  const redisService = { set: jest.fn().mockResolvedValue(undefined), del: jest.fn() };
  const activityLogService = { log: jest.fn().mockResolvedValue(undefined) };
  const jwtService = { sign: jest.fn(() => 'signed-jwt') };

  const service = new AuthService(
    databaseService as any,
    otpService as any,
    redisService as any,
    activityLogService as any,
    jwtService as any,
  );

  return { service, userModel, userDocs };
}

describe('AuthService — per-store buyer identity', () => {
  describe('signup', () => {
    it('allows the same email to register on two different stores', async () => {
      const { service, userDocs } = makeService();

      await service.signup({
        name: 'A',
        role: 'user',
        email: 'same@example.com',
        password: 'password123',
        storeId: 'storeA',
      } as any);

      await service.signup({
        name: 'B',
        role: 'user',
        email: 'same@example.com',
        password: 'differentpass',
        storeId: 'storeB',
      } as any);

      const accounts = userDocs.filter((d) => d.email === 'same@example.com');
      expect(accounts).toHaveLength(2);
      expect(accounts.map((a) => a.storeId).sort()).toEqual(['storeA', 'storeB']);
      // separate password hashes — independent accounts, not one shared identity
      expect(accounts[0].password).not.toEqual(accounts[1].password);
    });

    it('still rejects a second registration with the same email on the same store', async () => {
      const { service } = makeService();

      await service.signup({
        name: 'A',
        role: 'user',
        email: 'dup@example.com',
        password: 'password123',
        storeId: 'storeA',
      } as any);

      await expect(
        service.signup({
          name: 'A2',
          role: 'user',
          email: 'dup@example.com',
          password: 'password456',
          storeId: 'storeA',
        } as any),
      ).rejects.toThrow('User already exists');
    });
  });

  describe('login', () => {
    it('logs into only the correct store account when the email exists on multiple stores', async () => {
      const { service, userModel } = makeService();

      await service.signup({
        name: 'A',
        role: 'user',
        email: 'shared@example.com',
        password: 'passwordA',
        storeId: 'storeA',
      } as any);
      await service.signup({
        name: 'B',
        role: 'user',
        email: 'shared@example.com',
        password: 'passwordB',
        storeId: 'storeB',
      } as any);

      const accountA = await userModel.findOne({ email: 'shared@example.com', storeId: 'storeA' });
      const accountB = await userModel.findOne({ email: 'shared@example.com', storeId: 'storeB' });
      accountA.isVerified = true;
      accountB.isVerified = true;

      const loginA = await service.login({
        email: 'shared@example.com',
        password: 'passwordA',
        role: 'user',
        storeId: 'storeA',
      } as any);
      expect((loginA.data as any).user.id).toEqual(accountA._id);

      // correct password for A, but scoped to B — must not match A's account
      await expect(
        service.login({
          email: 'shared@example.com',
          password: 'passwordA',
          role: 'user',
          storeId: 'storeB',
        } as any),
      ).rejects.toThrow('Invalid email or password');

      const loginB = await service.login({
        email: 'shared@example.com',
        password: 'passwordB',
        role: 'user',
        storeId: 'storeB',
      } as any);
      expect((loginB.data as any).user.id).toEqual(accountB._id);
      expect((loginB.data as any).user.id).not.toEqual((loginA.data as any).user.id);
    });
  });

  describe('password reset', () => {
    it('resets only the targeted store account when the email exists on multiple stores', async () => {
      const { service, userModel } = makeService();

      await service.signup({
        name: 'A',
        role: 'user',
        email: 'reset@example.com',
        password: 'passwordA',
        storeId: 'storeA',
      } as any);
      await service.signup({
        name: 'B',
        role: 'user',
        email: 'reset@example.com',
        password: 'passwordB',
        storeId: 'storeB',
      } as any);

      const accountA = await userModel.findOne({ email: 'reset@example.com', storeId: 'storeA' });
      const accountB = await userModel.findOne({ email: 'reset@example.com', storeId: 'storeB' });
      const originalPasswordA = accountA.password;
      const originalPasswordB = accountB.password;

      // signup() itself already stamps a real, unconsumed email-verification
      // OTP on every new account (see AuthService.signup) — clear both
      // accounts' leftover OTP here to simulate "already verified, no
      // pending code," so the assertions below actually prove
      // forgotPassword's own storeId-scoping rather than just observing
      // accountB's own never-cleared signup OTP still sitting there.
      accountA.otp = null;
      accountB.otp = null;

      await service.forgotPassword('reset@example.com', 'user', 'storeA');

      expect(accountA.otp).toBeTruthy();
      // storeB's account must be untouched by a storeA-scoped reset request
      expect(accountB.otp).toBeFalsy();

      await service.resetPassword(
        'reset@example.com',
        'user',
        accountA.otp,
        'brandNewPassword',
        'storeA',
      );

      expect(accountA.password).not.toEqual(originalPasswordA);
      // storeB's password must be unaffected by storeA's reset
      expect(accountB.password).toEqual(originalPasswordB);
      // reset revokes existing sessions (tokenVersion bump); other store untouched
      expect(accountA.tokenVersion).toBe(1);
      expect(accountB.tokenVersion).toBeUndefined();
    });
  });

  describe('OTP attempt limit', () => {
    async function signedUpUnverified() {
      const ctx = makeService();
      await ctx.service.signup({
        name: 'A', role: 'user', email: 'otp@example.com', password: 'password123', storeId: 'storeA',
      } as any);
      const account = await ctx.userModel.findOne({ email: 'otp@example.com', storeId: 'storeA' });
      return { ...ctx, account };
    }

    it('generates a 6-digit numeric code', async () => {
      const { account } = await signedUpUnverified();
      expect(account.otp).toMatch(/^\d{6}$/);
    });

    it('accepts the right code within the budget', async () => {
      const { service, account } = await signedUpUnverified();
      await expect(service.verifyOtp('otp@example.com', 'user', account.otp, 'storeA')).resolves.toMatchObject({ success: true });
      expect(account.isVerified).toBe(true);
    });

    it('invalidates the code after 5 wrong guesses, even if the right code is then supplied', async () => {
      const { service, account } = await signedUpUnverified();
      const real = account.otp;
      const wrong = real === '111111' ? '222222' : '111111';

      for (let i = 0; i < 4; i++) {
        await expect(service.verifyOtp('otp@example.com', 'user', wrong, 'storeA')).rejects.toThrow('Invalid OTP');
      }
      await expect(service.verifyOtp('otp@example.com', 'user', wrong, 'storeA')).rejects.toThrow(/Too many incorrect attempts/);
      expect(account.otp).toBeNull();

      await expect(service.verifyOtp('otp@example.com', 'user', real, 'storeA')).rejects.toThrow('Invalid OTP');
      expect(account.isVerified).toBeFalsy();
    });

    it('resend issues a fresh code and resets the counter', async () => {
      const { service, account } = await signedUpUnverified();
      for (let i = 0; i < 5; i++) {
        await expect(service.verifyOtp('otp@example.com', 'user', '000000', 'storeA')).rejects.toThrow();
      }
      await service.resendOtp('otp@example.com', 'user', 'storeA');
      expect(account.otpAttempts).toBe(0);
      await expect(service.verifyOtp('otp@example.com', 'user', account.otp, 'storeA')).resolves.toMatchObject({ success: true });
    });

    it('applies the same cap to verify-reset-otp', async () => {
      const { service, account } = await signedUpUnverified();
      await service.forgotPassword('otp@example.com', 'user', 'storeA');
      const real = account.otp;
      for (let i = 0; i < 5; i++) {
        await expect(service.verifyResetOtp('otp@example.com', 'user', '000000', 'storeA')).rejects.toThrow();
      }
      await expect(service.verifyResetOtp('otp@example.com', 'user', real, 'storeA')).rejects.toThrow('Invalid OTP');
    });
  });
});

describe('AuthService — admin alert for a new seller', () => {
  function build(over: Record<string, any> = {}) {
    const seller: any = {
      _id: 'seller-1', name: 'Sam <b>', email: 'sam@shop.test', role: 'seller', otp: '123456',
      otpExpiresAt: new Date(Date.now() + 60_000), otpAttempts: 0, isVerified: false, tokenVersion: 0,
      save: jest.fn().mockResolvedValue(undefined), ...over,
    };
    const { model: sellerModel } = makeFakeModel([seller]);
    const notifications = { notifyAdmins: jest.fn().mockResolvedValue(2) };
    const service = new AuthService(
      { repositories: { userModel: makeFakeModel().model, sellerModel, adminModel: makeFakeModel().model, storeModel: makeFakeModel().model } } as any,
      { sendOtp: jest.fn() } as any,
      { set: jest.fn().mockResolvedValue(undefined), del: jest.fn() } as any,
      { log: jest.fn().mockResolvedValue(undefined) } as any,
      { sign: jest.fn(() => 'signed-jwt') } as any,
      notifications as any,
    );
    return { service, seller, notifications };
  }

  it('tells the admins once when a seller verifies their email for the first time', async () => {
    const { service, notifications } = build();
    await service.verifyOtp('sam@shop.test', 'seller', '123456');
    expect(notifications.notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notifications.notifyAdmins.mock.calls[0][0]).toMatchObject({ type: 'admin_new_seller', title: 'New seller signed up' });
  });

  it('does not alert again for a seller who was already verified', async () => {
    const { service, notifications } = build({ isVerified: true });
    await expect(service.verifyOtp('sam@shop.test', 'seller', '123456')).rejects.toThrow(/already verified/);
    expect(notifications.notifyAdmins).not.toHaveBeenCalled();
  });

  it('never alerts for a store customer (role user)', async () => {
    const { service, notifications } = build();
    await expect(service.verifyOtp('sam@shop.test', 'user', '123456', 'storeA')).rejects.toBeDefined();
    expect(notifications.notifyAdmins).not.toHaveBeenCalled();
  });

  it('still verifies the seller when the notifications module is missing', async () => {
    const { seller } = build();
    const { model: sellerModel } = makeFakeModel([seller]);
    const service = new AuthService(
      { repositories: { userModel: makeFakeModel().model, sellerModel, adminModel: makeFakeModel().model, storeModel: makeFakeModel().model } } as any,
      { sendOtp: jest.fn() } as any,
      { set: jest.fn().mockResolvedValue(undefined), del: jest.fn() } as any,
      { log: jest.fn().mockResolvedValue(undefined) } as any,
      { sign: jest.fn(() => 'signed-jwt') } as any,
    );
    await expect(service.verifyOtp('sam@shop.test', 'seller', '123456')).resolves.toMatchObject({ success: true });
  });
});

describe('AuthService — admin two-factor sign-in', () => {
  const bcrypt = require('bcrypt');
  async function build(twoFactorEnabled: boolean) {
    const admin: any = {
      _id: 'admin-1', name: 'Owner', email: 'owner@solvexo.test', role: 'admin', isVerified: true, status: 'active',
      tokenVersion: 0, twoFactorEnabled, password: await bcrypt.hash('pass-1234', 4),
    };
    const { model: adminModel } = makeFakeModel([admin]);
    (adminModel as any).findById = jest.fn(async () => admin);
    const sign = jest.fn(() => 'signed-jwt');
    const adminSecurity = { assertCanAttempt: jest.fn(), recordFailure: jest.fn(), onSuccess: jest.fn(async () => ({ sid: 's1' })) };
    const adminTwoFactor = {
      signChallenge: jest.fn(() => 'challenge-token'),
      verifyChallenge: jest.fn(() => ({ adminId: 'admin-1', tokenVersion: 0 })),
      verifyLoginCode: jest.fn(async (_id: string, code: string) => ({ ok: code === '123456', usedRecoveryCode: false, recoveryCodesLeft: 10 })),
    };
    const service = new AuthService(
      { repositories: { userModel: makeFakeModel().model, sellerModel: makeFakeModel().model, adminModel, storeModel: makeFakeModel().model } } as any,
      { sendOtp: jest.fn() } as any,
      { set: jest.fn().mockResolvedValue(undefined), del: jest.fn() } as any,
      { log: jest.fn().mockResolvedValue(undefined) } as any,
      { sign } as any,
      undefined,
      adminSecurity as any,
      adminTwoFactor as any,
    );
    return { service, admin, sign, adminSecurity, adminTwoFactor };
  }
  const creds = { email: 'owner@solvexo.test', password: 'pass-1234', role: 'admin' } as any;

  it('a correct password with two-factor on returns a challenge, never a session', async () => {
    const { service, sign, adminSecurity } = await build(true);
    const res: any = await service.login(creds);
    expect(res.data).toEqual({ twoFactorRequired: true, challengeToken: 'challenge-token' });
    expect(sign).not.toHaveBeenCalled();
    expect(adminSecurity.onSuccess).not.toHaveBeenCalled();
  });

  it('admins without two-factor still sign in in one step', async () => {
    const { service } = await build(false);
    const res: any = await service.login(creds);
    expect(res.data.token.accessToken).toBe('signed-jwt');
  });

  it('the code step issues the session; a wrong code counts toward the lockout', async () => {
    const { service, adminSecurity } = await build(true);
    await expect(service.completeAdminTwoFactorLogin('challenge-token', '000000')).rejects.toThrow("didn't match");
    expect(adminSecurity.recordFailure).toHaveBeenCalledTimes(1);
    const res: any = await service.completeAdminTwoFactorLogin('challenge-token', '123456');
    expect(res.data.token.accessToken).toBe('signed-jwt');
    expect(adminSecurity.onSuccess).toHaveBeenCalledTimes(1);
  });

  it('a password reset after the password step voids the challenge', async () => {
    const { service, admin } = await build(true);
    admin.tokenVersion = 1;
    await expect(service.completeAdminTwoFactorLogin('challenge-token', '123456')).rejects.toThrow('expired');
  });
});
