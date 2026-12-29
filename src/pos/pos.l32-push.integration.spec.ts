/* eslint-disable prettier/prettier */
import { PosDeviceService } from './pos-device.service';
import { FirebaseAdminService } from '../firebase/firebase.config';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_POS_TILL_JOB } from '../queues/queue.constants';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';

/** L3.2 — till push tokens: registry, cleanup on revoke / sign-out, and the "New online order" fan-out (real Mongo, fake FCM). */
jest.setTimeout(120_000);
let h: MongoHarness; let devices: PosDeviceService;
beforeAll(async () => { process.env.JWT_SECRET = 'test-secret'; h = await startMongoHarness(); });
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); devices = new PosDeviceService({ repositories: h.repos } as any); });
const reg = async (s: any, name: string) => (await devices.register(s.sellerId, { storeId: s.storeId, registerId: s.registerId, name }, '1.1.1.1')).data;
const row = (id: string) => h.repos.posDeviceModel.findById(id).select('+pushToken').lean() as any;

describe('till push tokens', () => {
  it('saves a token, never exposes it in list(), moves it when another till claims it, clears on empty', async () => {
    const s = await seedStore(h); const a = await reg(s, 'A'); const b = await reg(s, 'B');
    await devices.setPushToken(a.deviceId, s.storeId, 'tok-1');
    expect((await row(a.deviceId)).pushToken).toBe('tok-1');
    expect(JSON.stringify((await devices.list(s.sellerId, s.storeId)).data)).not.toContain('tok-1');
    await devices.setPushToken(b.deviceId, s.storeId, 'tok-1');
    expect((await row(a.deviceId)).pushToken).toBeNull();
    expect((await row(b.deviceId)).pushToken).toBe('tok-1');
    await devices.setPushToken(b.deviceId, s.storeId, null);
    expect((await row(b.deviceId)).pushToken).toBeNull();
  });
  it('is removed when the owner revokes the till and when the till signs itself out', async () => {
    const s = await seedStore(h); const a = await reg(s, 'A'); const b = await reg(s, 'B');
    await devices.setPushToken(a.deviceId, s.storeId, 'ta'); await devices.setPushToken(b.deviceId, s.storeId, 'tb');
    await devices.revoke(s.sellerId, s.storeId, a.deviceId);
    await devices.signOutSelf(b.deviceId, s.storeId);
    expect((await row(a.deviceId)).pushToken).toBeNull();
    expect((await row(b.deviceId)).pushToken).toBeNull();
  });
  it('a revoked till cannot register a token', async () => {
    const s = await seedStore(h); const a = await reg(s, 'A');
    await devices.revoke(s.sellerId, s.storeId, a.deviceId);
    await devices.setPushToken(a.deviceId, s.storeId, 'late');
    expect((await row(a.deviceId)).pushToken).toBeNull();
  });
});

describe('sendToPosTills', () => {
  const make = (send: jest.Mock) => {
    const svc: any = Object.create(FirebaseAdminService.prototype);
    svc.databaseService = { repositories: h.repos }; svc.logger = { error: jest.fn(), log: jest.fn(), warn: jest.fn() }; svc.pushLog = [];
    svc.messaging = { sendEachForMulticast: send };
    return svc as FirebaseAdminService;
  };
  it('sends only to ACTIVE tills of THIS store with a token; prunes dead tokens; payload has no customer data', async () => {
    const s = await seedStore(h); const other = await seedStore(h);
    const a = await reg(s, 'A'); const b = await reg(s, 'B'); const c = await reg(s, 'C'); const o = await reg(other, 'O');
    await devices.setPushToken(a.deviceId, s.storeId, 'ta'); await devices.setPushToken(b.deviceId, s.storeId, 'tb');
    await devices.setPushToken(c.deviceId, s.storeId, 'tc'); await devices.setPushToken(o.deviceId, other.storeId, 'to');
    await h.repos.posDeviceModel.updateOne({ _id: c.deviceId }, { $set: { status: 'revoked' } }); // revoked by other means: still not sent to
    const send = jest.fn(async (m: any) => ({ successCount: 1, failureCount: 1, responses: m.tokens.map((t: string) => t === 'tb' ? { success: false, error: { code: 'messaging/registration-token-not-registered' } } : { success: true }) }));
    const n = await make(send as any).sendToPosTills(s.storeId, { title: 'New online order #1234', body: 'x', data: { type: 'pos_online_order', orderId: 'o1' } });
    expect(n).toBe(1);
    const msg: any = send.mock.calls[0][0];
    expect(msg.tokens.sort()).toEqual(['ta', 'tb']);
    expect(msg.notification.title).toBe('New online order #1234');
    expect((await row(b.deviceId)).pushToken).toBeNull();
    expect((await row(a.deviceId)).pushToken).toBe('ta');
  });
  it('no tokens → no FCM call; FCM not configured → 0', async () => {
    const s = await seedStore(h); await reg(s, 'A');
    const send = jest.fn();
    expect(await make(send as any).sendToPosTills(s.storeId, { title: 't', body: 'b' })).toBe(0);
    expect(send).not.toHaveBeenCalled();
    const off: any = make(send as any); off.messaging = null;
    expect(await off.sendToPosTills(s.storeId, { title: 't', body: 'b' })).toBe(0);
  });
});

describe('notifyPosTillsNewOnlineOrder', () => {
  it('queues a till job with title/ids only, and falls back inline when the queue is down; never throws', async () => {
    const add = jest.fn().mockResolvedValue(undefined);
    const svc: any = Object.create(NotificationsService.prototype);
    svc.queue = { add }; svc.logger = { warn: jest.fn() };
    await svc.notifyPosTillsNewOnlineOrder('st1', 'ord1', 1234);
    expect(add).toHaveBeenCalledWith(NOTIFICATION_POS_TILL_JOB, expect.objectContaining({ storeId: 'st1', title: 'New online order #1234', data: { type: 'pos_online_order', storeId: 'st1', orderId: 'ord1', orderNumber: '1234' } }));
    expect(JSON.stringify(add.mock.calls[0][1])).not.toMatch(/email|phone|address|name"/i);
    const inline = jest.fn().mockResolvedValue(0);
    svc.queue = { add: jest.fn().mockRejectedValue(new Error('redis down')) }; svc.firebaseAdminService = { sendToPosTills: inline };
    await expect(svc.notifyPosTillsNewOnlineOrder('st1', 'ord1', 7)).resolves.toBeUndefined();
    expect(inline).toHaveBeenCalledWith('st1', expect.objectContaining({ title: 'New online order #7' }));
  });
});

describe('push status + test (FIX-12)', () => {
  const OLD = process.env.FIREBASE_SERVICE_ACCOUNT;
  afterEach(() => { if (OLD === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT; else process.env.FIREBASE_SERVICE_ACCOUNT = OLD; });
  it('says "not configured" without the env var and never returns key material', () => {
    delete process.env.FIREBASE_SERVICE_ACCOUNT;
    const svc = new FirebaseAdminService({ repositories: h.repos } as any);
    const st = svc.status();
    expect(st).toMatchObject({ configured: false, ready: false, projectId: null });
    expect(JSON.stringify(st)).not.toMatch(/private_key|BEGIN/);
  });
  it('says not ready for unreadable credentials', () => {
    process.env.FIREBASE_SERVICE_ACCOUNT = Buffer.from('not json').toString('base64');
    const st = new FirebaseAdminService({ repositories: h.repos } as any).status();
    expect(st).toMatchObject({ configured: true, ready: false });
  });
  it('sendTestToToken sends one harmless message, reports FCM errors by code only', async () => {
    const svc: any = Object.create(FirebaseAdminService.prototype);
    svc.logger = { warn: jest.fn() };
    svc.messaging = { send: jest.fn().mockResolvedValue('id') };
    expect(await svc.sendTestToToken('tok')).toEqual({ sent: true });
    expect(svc.messaging.send.mock.calls[0][0].data).toEqual({ type: 'pos_test' });
    svc.messaging = { send: jest.fn().mockRejectedValue({ code: 'messaging/registration-token-not-registered' }) };
    expect(await svc.sendTestToToken('tok')).toEqual({ sent: false, code: 'messaging/registration-token-not-registered' });
    svc.messaging = null;
    expect((await svc.sendTestToToken('tok')).sent).toBe(false);
  });
  it('pushTokenRow returns the active till\'s token only', async () => {
    const s = await seedStore(h); const a = await reg(s, 'A');
    await devices.setPushToken(a.deviceId, s.storeId, 'tok-z');
    expect(((await devices.pushTokenRow(a.deviceId, s.storeId)) as any).pushToken).toBe('tok-z');
    await devices.revoke(s.sellerId, s.storeId, a.deviceId);
    expect(await devices.pushTokenRow(a.deviceId, s.storeId)).toBeNull();
  });
});

describe('till push log (FIX-12e)', () => {
  const make = (send: jest.Mock) => {
    const svc: any = Object.create(FirebaseAdminService.prototype);
    svc.databaseService = { repositories: h.repos }; svc.logger = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };
    svc.messaging = { sendEachForMulticast: send }; svc.pushLog = [];
    return svc as FirebaseAdminService;
  };
  it('records order number, store, targeted / accepted and FCM error codes — never tokens', async () => {
    const s = await seedStore(h); const a = await reg(s, 'A'); const b = await reg(s, 'B');
    await devices.setPushToken(a.deviceId, s.storeId, 'SECRET-TOKEN-A'); await devices.setPushToken(b.deviceId, s.storeId, 'SECRET-TOKEN-B');
    const send = jest.fn(async (m: any) => ({ successCount: 1, failureCount: 1, responses: m.tokens.map((t: string) => t === 'SECRET-TOKEN-B' ? { success: false, error: { code: 'messaging/third-party-auth-error' } } : { success: true }) }));
    const svc = make(send as any);
    await svc.sendToPosTills(s.storeId, { title: 't', body: 'b', data: { type: 'pos_online_order', orderNumber: 'ORD-1', storeId: s.storeId } });
    const [e] = svc.recentPushes();
    expect(e).toMatchObject({ type: 'pos_online_order', orderNumber: 'ORD-1', storeId: s.storeId, targeted: 2, accepted: 1, failed: 1, errorCodes: ['messaging/third-party-auth-error'] });
    expect(JSON.stringify(svc.recentPushes())).not.toContain('SECRET');
  });
  it('records "no registered tills" and "not configured", and keeps only the last 10', async () => {
    const s = await seedStore(h);
    const svc = make(jest.fn() as any);
    await svc.sendToPosTills(s.storeId, { title: 't', body: 'b', data: { type: 'pos_online_order', orderNumber: 'ORD-2' } });
    expect(svc.recentPushes()[0]).toMatchObject({ orderNumber: 'ORD-2', targeted: 0, errorCodes: ['no_registered_tills'] });
    (svc as any).messaging = null;
    await svc.sendToPosTills(s.storeId, { title: 't', body: 'b', data: { orderNumber: 'ORD-3' } });
    expect(svc.recentPushes()[0].errorCodes).toEqual(['not_configured']);
    for (let i = 0; i < 12; i++) await svc.sendToPosTills(s.storeId, { title: 't', body: 'b', data: { orderNumber: `N${i}` } });
    expect(svc.recentPushes()).toHaveLength(10);
  });
});
