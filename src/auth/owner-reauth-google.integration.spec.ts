/* eslint-disable prettier/prettier */
import 'reflect-metadata';
import * as bcrypt from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import { Types } from 'mongoose';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { THROTTLER_LIMIT } from '@nestjs/throttler/dist/throttler.constants';
import { AuthService, OWNER_REAUTH_FAIL_LIMIT } from './auth.service';
import { AuthController } from './auth.controller';
import { LoginDto } from './dto/login.dto';
import { UsedReauthToken, UsedReauthTokenSchema } from './schemas/used-reauth-token.schema';
import { PosDeviceService } from '../pos/pos-device.service';
import { MongoHarness, startMongoHarness } from '../pos/testing/mongo-harness';
import { POS_CAPABILITIES } from '../pos/pos-capabilities.controller';

/** G6.7: owner unlock with a fresh Google/Apple ID token. REAL Mongo (transactions, the unique used-token index, the audit rows). */
jest.setTimeout(120_000);
let h: MongoHarness;
beforeAll(async () => {
  h = await startMongoHarness();
  h.repos.usedReauthTokenModel = h.conn.model(UsedReauthToken.name, UsedReauthTokenSchema);
  await h.repos.usedReauthTokenModel.syncIndexes();
});
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); await h.repos.usedReauthTokenModel.deleteMany({}); });

const WEB = 'web-client.apps.googleusercontent.com';
const jwt = new JwtService({ secret: 'test-secret', signOptions: { expiresIn: '7d' } });
const redis: any = { set: async () => undefined, isConnected: false };
const stub: any = new Proxy({}, { get: () => jest.fn(async () => undefined) });
let appleClaims: any = null;
class TestAuth extends AuthService {
  protected async verifyAppleIdToken() { if (!appleClaims) throw new Error('bad apple token'); return appleClaims; }
}
let twoFactorOn = false;
const mtf: any = { isEnabled: async () => twoFactorOn, signChallenge: () => 'challenge-jwt' };
function auth() {
  const a = new TestAuth({ repositories: h.repos } as any, { sendOtp: jest.fn() } as any, redis, stub, jwt, undefined, undefined, undefined, undefined, mtf, h.repos.usedReauthTokenModel);
  // Same checks Google's library makes on a real token: the audience must be one of the configured client ids.
  (a as any).googleClient = {
    verifyIdToken: async ({ idToken, audience }: any) => {
      let c: any; try { c = JSON.parse(idToken); } catch { throw new Error('Wrong number of segments'); }
      const ok = (Array.isArray(audience) ? audience : [audience]).includes(c.aud);
      if (!ok) throw new Error('Wrong recipient, payload audience != requiredAudience');
      return { getPayload: () => c };
    },
  };
  return a;
}
const nowSec = () => Math.floor(Date.now() / 1000);
let seq = 0;
const gtoken = (sub: string, o: any = {}) => JSON.stringify({ sub, aud: WEB, iat: nowSec() - 5, exp: nowSec() + 3500, nonce: ++seq, ...o });
const dto = (token: string, storeId: string, o: any = {}) => ({ authProvider: 'google', token, ownerStoreId: storeId, role: 'seller', deviceId: 'dev-1', ...o }) as any;

async function seed(o: any = {}) {
  const sellerId = new Types.ObjectId();
  const storeId = new Types.ObjectId();
  await h.repos.sellerModel.collection.insertOne({ _id: sellerId, name: 'Olive', email: `o${sellerId}@example.com`, role: 'seller', status: 'active', isDelete: false, tokenVersion: 0, isVerified: true, authProvider: 'google', providerId: 'g-owner', ...o });
  await h.repos.storeModel.collection.insertOne({ _id: storeId, sellerId: String(sellerId), name: 'Shop', slug: `shop-${storeId}` });
  return { sellerId: String(sellerId), storeId: String(storeId) };
}
const audits = (storeId: string) => h.repos.posAuditLogModel.find({ storeId }).sort({ createdAt: 1 }).lean();
const rejectsWith = (p: Promise<any>, code: string) => expect(p).rejects.toMatchObject({ response: { code } });

beforeEach(() => { process.env.GOOGLE_CLIENT_ID = `${WEB}, ios-client.apps.googleusercontent.com`; process.env.APPLE_CLIENT_ID = 'com.solvexo.pos'; twoFactorOn = false; appleClaims = null; });

describe('Google owner unlock', () => {
  it('the owner unlocks: same session the password path issues, reauthMethods included, success audited, the token never stored or logged', async () => {
    const { sellerId, storeId } = await seed();
    const token = gtoken('g-owner');
    const res: any = await auth().ownerReauth(dto(token, storeId), { ip: '1.2.3.4' });
    expect(res.success).toBe(true);
    expect(String(res.data.user.id)).toBe(sellerId);
    expect(res.data.user.reauthMethods).toEqual(['google']);
    const decoded: any = jwt.verify(res.data.token.accessToken);
    expect(decoded).toMatchObject({ role: 'seller', tokenVersion: 0 }); // identical claims to the password login
    const rows: any[] = await audits(storeId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'owner_unlock_success', targetType: 'owner', targetId: sellerId, deviceId: 'dev-1', metadata: { method: 'google', outcome: 'success', actorId: sellerId } });
    expect(JSON.stringify(rows)).not.toContain(token);
    const used: any[] = await h.repos.usedReauthTokenModel.find({}).lean();
    expect(used).toHaveLength(1);
    expect(JSON.stringify(used)).not.toContain('g-owner');
    expect(used[0].tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("another Google account fails: wrong account, audited as a failure", async () => {
    const { storeId } = await seed();
    await h.repos.sellerModel.collection.insertOne({ _id: new Types.ObjectId(), name: 'Other', email: 'x@example.com', role: 'seller', status: 'active', isDelete: false, isVerified: true, authProvider: 'google', providerId: 'g-other' });
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-other'), storeId)), 'OWNER_REAUTH_WRONG_ACCOUNT'); // a real seller, but not this store's owner
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-nobody'), storeId)), 'OWNER_REAUTH_WRONG_ACCOUNT'); // no account at all
    const rows: any[] = await audits(storeId);
    expect(rows.map((r) => [r.action, r.metadata.reason])).toEqual([['owner_unlock_failed', 'not_store_owner'], ['owner_unlock_failed', 'no_matching_account']]);
    expect(await h.repos.usedReauthTokenModel.countDocuments({})).toBe(0);
  });

  it('never matches by e-mail: the token carries the owner’s e-mail but another sub → refused', async () => {
    const { storeId } = await seed({ email: 'owner@example.com' });
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-different', { email: 'owner@example.com', email_verified: true }), storeId)), 'OWNER_REAUTH_WRONG_ACCOUNT');
  });

  it('a token minted for another app’s client id fails', async () => {
    const { storeId } = await seed();
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-owner', { aud: 'someone-elses-app.apps.googleusercontent.com' }), storeId)), 'OWNER_REAUTH_INVALID_TOKEN');
    await rejectsWith(auth().ownerReauth(dto('not-a-token', storeId)), 'OWNER_REAUTH_INVALID_TOKEN');
    expect((await audits(storeId)).map((r: any) => r.metadata.reason)).toEqual(['invalid_token', 'invalid_token']);
  });

  it('the iOS client id from the same configured list is accepted', async () => {
    const { storeId } = await seed();
    const res: any = await auth().ownerReauth(dto(gtoken('g-owner', { aud: 'ios-client.apps.googleusercontent.com' }), storeId));
    expect(res.success).toBe(true);
  });

  it('a stale token fails (and one dated in the future too)', async () => {
    const { storeId } = await seed();
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-owner', { iat: nowSec() - 3600 }), storeId)), 'OWNER_REAUTH_STALE');
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-owner', { iat: nowSec() + 3600 }), storeId)), 'OWNER_REAUTH_STALE');
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-owner', { iat: undefined }), storeId)), 'OWNER_REAUTH_STALE');
  });

  it('a token works once: the second use fails, also when two requests race', async () => {
    const { storeId } = await seed();
    const token = gtoken('g-owner');
    await auth().ownerReauth(dto(token, storeId));
    await rejectsWith(auth().ownerReauth(dto(token, storeId)), 'OWNER_REAUTH_REUSED');
    const racing = gtoken('g-owner');
    const results = await Promise.allSettled([auth().ownerReauth(dto(racing, storeId)), auth().ownerReauth(dto(racing, storeId))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await h.repos.usedReauthTokenModel.countDocuments({})).toBe(2);
  });

  it('a password-only account cannot use Google (no stored provider id to match)', async () => {
    const { storeId } = await seed({ authProvider: null, providerId: null, password: await bcrypt.hash('pw12345!', 4) });
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-owner'), storeId)), 'OWNER_REAUTH_WRONG_ACCOUNT');
  });

  it('a Google-only account cannot use the password path', async () => {
    await seed({ email: 'g@example.com' });
    await expect(auth().login({ email: 'g@example.com', password: 'anything', role: 'seller' } as any)).rejects.toMatchObject({ status: 401 });
  });

  it('a manager / cashier cannot elevate: employees are not sellers, and a non-seller role is refused outright', async () => {
    const { storeId } = await seed();
    await h.repos.employeeModel.collection.insertOne({ _id: new Types.ObjectId(), storeId, name: 'Mia', role: 'manager', providerId: 'g-manager', authProvider: 'google' });
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-manager'), storeId)), 'OWNER_REAUTH_WRONG_ACCOUNT');
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-owner'), storeId, { role: 'staff' })), 'OWNER_REAUTH_INVALID_REQUEST');
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-owner'), storeId, { role: 'user' })), 'OWNER_REAUTH_INVALID_REQUEST');
  });

  it('the owner of ANOTHER store cannot unlock this one', async () => {
    const a = await seed();
    const b = await seed({ providerId: 'g-owner-b' });
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-owner-b'), a.storeId)), 'OWNER_REAUTH_WRONG_ACCOUNT');
    expect(((await auth().ownerReauth(dto(gtoken('g-owner-b'), b.storeId))) as any).success).toBe(true);
  });

  it('a suspended owner is refused', async () => {
    const { storeId } = await seed({ status: 'suspended' });
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-owner'), storeId)), 'OWNER_REAUTH_WRONG_ACCOUNT');
  });

  it('an owner with two-factor on gets the same challenge as the password path (token consumed, no session)', async () => {
    const { storeId } = await seed();
    twoFactorOn = true;
    const res: any = await auth().ownerReauth(dto(gtoken('g-owner'), storeId));
    expect(res.data).toEqual({ twoFactorRequired: true, challengeToken: 'challenge-jwt' });
    expect((await audits(storeId))[0]).toMatchObject({ action: 'owner_unlock_challenge' });
  });

  it('repeated failures against one store are rate limited and audited', async () => {
    const { storeId } = await seed();
    for (let i = 0; i < OWNER_REAUTH_FAIL_LIMIT; i++) await rejectsWith(auth().ownerReauth(dto(gtoken('g-nobody'), storeId)), 'OWNER_REAUTH_WRONG_ACCOUNT');
    await rejectsWith(auth().ownerReauth(dto(gtoken('g-owner'), storeId)), 'OWNER_REAUTH_RATE_LIMITED'); // even the real owner waits
    const rows: any[] = await audits(storeId);
    expect(rows[rows.length - 1]).toMatchObject({ action: 'owner_unlock_blocked', metadata: { reason: 'rate_limited' } });
  });
});

describe('Apple (same pattern)', () => {
  it('unlocks with a fresh Apple token whose sub is stored on the owner; refused when Apple is not configured', async () => {
    const { storeId } = await seed({ authProvider: 'apple', providerId: 'apple-owner' });
    appleClaims = { sub: 'apple-owner', iat: nowSec() - 5, aud: 'com.solvexo.pos' };
    const res: any = await auth().ownerReauth(dto('apple-id-token-1', storeId, { authProvider: 'apple' }));
    expect(res.data.user.reauthMethods).toEqual(['apple']);
    delete process.env.APPLE_CLIENT_ID;
    await rejectsWith(auth().ownerReauth(dto('apple-id-token-2', storeId, { authProvider: 'apple' })), 'OWNER_REAUTH_NOT_ENABLED');
  });
});

describe('reauthMethods and the unchanged password path', () => {
  it('password login: works exactly as before and now lists its methods', async () => {
    await seed({ email: 'pw@example.com', password: await bcrypt.hash('pw12345!', 4), authProvider: null, providerId: null });
    const res: any = await auth().login({ email: 'pw@example.com', password: 'pw12345!', role: 'seller' } as any);
    expect(res.success).toBe(true);
    expect(res.data.user.reauthMethods).toEqual(['password']);
    await expect(auth().login({ email: 'pw@example.com', password: 'wrong', role: 'seller' } as any)).rejects.toMatchObject({ status: 401 });
  });

  it('an account with a password AND a linked Google lists both; the profile carries them too', async () => {
    const { sellerId } = await seed({ email: 'both@example.com', password: await bcrypt.hash('pw12345!', 4) });
    const profile: any = await auth().getProfile(sellerId, 'seller');
    expect(profile.data.reauthMethods).toEqual(['password', 'google']);
    expect(profile.data.password).toBeUndefined();
    expect(profile.data.email).toBe('both@example.com');
  });

  it('buyers’ profile and login responses gain no field', async () => {
    const uid = new Types.ObjectId();
    await h.repos.userModel.collection.insertOne({ _id: uid, name: 'B', email: 'b@example.com', role: 'user', status: 'active', isDelete: false, isVerified: true, password: await bcrypt.hash('pw12345!', 4), storeId: null });
    const res: any = await auth().login({ email: 'b@example.com', password: 'pw12345!', role: 'user' } as any);
    expect(res.data.user.reauthMethods).toBeUndefined();
  });
});

describe('till (device token) learns the owner’s methods', () => {
  it('ownerReauthMethods reads them for the device’s owner', async () => {
    const { sellerId } = await seed({ password: await bcrypt.hash('pw12345!', 4) });
    const svc = new PosDeviceService({ repositories: h.repos } as any);
    expect(await svc.ownerReauthMethods(sellerId)).toEqual(['password', 'google']);
    expect(await svc.ownerReauthMethods(String(new Types.ObjectId()))).toEqual([]);
  });
});

describe('route', () => {
  const controller = () => { const c = Object.create(AuthController.prototype) as any; c.authService = auth(); c.guestSessions = { mergeFromAuthResult: jest.fn() }; return c; };

  it('POST /api/auth/login with authProvider unlocks; without it the password service runs', async () => {
    const { storeId } = await seed();
    const c = controller();
    const spy = jest.spyOn(c.authService, 'login');
    const res: any = await c.login({ headers: {}, ip: '9.9.9.9' }, { cookie: jest.fn() }, dto(gtoken('g-owner'), storeId));
    expect(res.success).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it('the route stays public-tier and throttled per IP (10/min); no new route was added', () => {
    const h2 = AuthController.prototype.login;
    expect(Reflect.getMetadata(THROTTLER_LIMIT + 'default', h2)).toBe(10);
    expect(Reflect.getMetadata('path', h2)).toBe('login');
    expect(Reflect.getMetadata('path', AuthController)).toBe('api/auth');
  });

  it('capabilities advertise owner-reauth-google', () => {
    expect(POS_CAPABILITIES.features).toContain('owner-reauth-google');
  });

  it('LoginDto: password/e-mail required without authProvider; token + store required with it', async () => {
    const v = async (o: any) => (await validate(plainToInstance(LoginDto, o))).length;
    expect(await v({ email: 'a@b.co', password: 'x', role: 'seller' })).toBe(0);
    expect(await v({ role: 'seller' })).toBeGreaterThan(0);
    expect(await v({ authProvider: 'google', token: 't', ownerStoreId: 's', role: 'seller' })).toBe(0);
    expect(await v({ authProvider: 'google', role: 'seller' })).toBeGreaterThan(0);
    expect(await v({ authProvider: 'facebook', token: 't', ownerStoreId: 's', role: 'seller' })).toBeGreaterThan(0);
  });
});
