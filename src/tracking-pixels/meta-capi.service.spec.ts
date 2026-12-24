/* eslint-disable prettier/prettier */
import { MetaCapiService } from './meta-capi.service';
import { decryptCredential, encryptCredential } from '@/common/credential-encryption.util';

process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY = process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY || 'test-key-for-capi-spec-0123456789';

const STORE = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const ORDER = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const TOKEN = 'EAAB-secret-token-1234567890abcdef';

/** A query that can be awaited, or chained with select / sort / limit / lean. */
const q = (v: unknown): any => { const o: any = { select: () => o, lean: () => o, sort: () => o, limit: () => o, then: (res: any, rej: any) => Promise.resolve(v).then(res, rej) }; return o; };

function setup(over: { creds?: any; pixel?: any; orders?: any[]; user?: any; duplicate?: boolean; fetchOk?: boolean } = {}) {
  const created: any[] = []; const marks: any[] = [];
  const creds = { findOne: () => q(over.creds === undefined ? { storeId: STORE, enabled: true, tokenEnc: encryptCredential(TOKEN, 'INTEGRATIONS'), testEventCode: null } : over.creds), updateOne: jest.fn(), deleteOne: jest.fn() };
  const events = {
    create: async (d: any) => { if (over.duplicate) { const e: any = new Error('dup'); e.code = 11000; throw e; } created.push(d); },
    updateOne: async (f: any, u: any) => { marks.push(u.$set); }, find: () => q([]),
  };
  const now = new Date();
  const orders = over.orders ?? [{
    _id: ORDER, userId: 'u1', orderNumber: 'ORD-1001', currency: 'PKR', createdAt: now, isDelete: false,
    shippingAddress: { recipientName: 'Ali Raza', phoneNumber: '0300 1234567', city: 'Lahore', zipCode: '54000', country: 'PK' },
    sellerOrders: [{ storeId: STORE, items: [{ productId: 'p1', variantId: 'v1', quantity: 2, price: 500, totalPrice: 1000, status: 'processing' }], shippingFee: 0 }],
    totalAmount: 1000, subtotal: 1000,
  }];
  const repos: any = {
    storeModel: { findOne: () => q({ _id: STORE, slug: 'shop', country: 'PK', customDomains: [], customDomainStatus: 'none' }) },
    trackingPixelSettingsModel: { findOne: () => q(over.pixel === undefined ? { facebookPixelId: '123456789012345' } : over.pixel) },
    orderModel: { find: () => q(orders) },
    userModel: { findById: () => q(over.user ?? { email: 'ali@example.com', isGuest: false, phone: '0300 1234567', name: 'Ali Raza' }) },
  };
  const svc = new MetaCapiService({ repositories: repos } as any, creds as any, events as any);
  return { svc, created, marks, creds };
}

const body = { orderIds: [ORDER], eventId: 'ORD-1001', sourceUrl: 'https://shop.solvexo.store/checkout/done', fbp: 'fb.1.1700000000000.1234567890' };
const user = { userId: 'u1', storeId: STORE };
const info = { ip: '203.0.113.9', userAgent: 'UA/1' };

let sent: any[] = [];
const realFetch = (global as any).fetch;
function mockFetch(ok = true, errMsg = 'Invalid token') {
  sent = [];
  (global as any).fetch = async (url: string, init: any) => { sent.push({ url, init, body: JSON.parse(init.body) }); return ok ? { ok: true, status: 200, json: async () => ({ events_received: 1 }) } : { ok: false, status: 400, json: async () => ({ error: { message: errMsg } }) }; };
}
describe('MetaCapiService.reportPurchase', () => {
  beforeEach(() => { (global as any).fetch = realFetch; });

  it('sends one Purchase to Meta with the order value, the browser event id and hashed customer details', async () => {
    mockFetch();
    const { svc, created, marks } = setup();
    const r = await svc.reportPurchase(user, STORE, body, info);
    expect(r).toEqual({ sent: true });
    expect(sent.length).toBe(1);
    expect(sent[0].url.startsWith('https://graph.facebook.com/')).toBe(true);
    expect(sent[0].url.includes('/123456789012345/events?access_token=')).toBe(true);
    const ev = sent[0].body.data[0];
    expect(ev.event_name).toBe('Purchase');
    expect(ev.event_id).toBe('ORD-1001');
    expect(ev.action_source).toBe('website');
    expect(ev.custom_data.value).toBe(1000);
    expect(ev.custom_data.currency).toBe('PKR');
    expect(ev.custom_data.content_ids).toEqual(['v1']); // the variant id = the catalog item id in our feeds
    expect(ev.user_data.client_ip_address).toBe('203.0.113.9');
    expect(ev.user_data.fbp).toBe('fb.1.1700000000000.1234567890');
    expect(created.length).toBe(1);
    expect(marks[marks.length - 1].status).toBe('sent');
    // nothing personal travels unhashed
    const wire = JSON.stringify(sent[0].body);
    expect(wire.includes('ali@example.com')).toBe(false);
    expect(wire.includes('Ali Raza')).toBe(false);
    expect(wire.includes('0300')).toBe(false);
    expect(sent[0].body.test_event_code).toBe(undefined);
  });

  it('adds the test event code only while the seller has one saved', async () => {
    mockFetch();
    const { svc } = setup({ creds: { storeId: STORE, enabled: true, tokenEnc: encryptCredential(TOKEN, 'INTEGRATIONS'), testEventCode: 'TEST42' } });
    await svc.reportPurchase(user, STORE, body, info);
    expect(sent[0].body.test_event_code).toBe('TEST42');
  });

  it('does nothing when the seller has not switched it on, or has no pixel', async () => {
    mockFetch();
    expect(await setup({ creds: { storeId: STORE, enabled: false, tokenEnc: 'x' } }).svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'off' });
    expect(await setup({ creds: null }).svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'off' });
    expect(await setup({ pixel: null }).svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'off' });
    expect(sent.length).toBe(0);
  });

  it("only the buyer's own order counts: someone else's order id is refused", async () => {
    mockFetch();
    const r = await setup({ orders: [] }).svc.reportPurchase({ userId: 'someone-else', storeId: STORE }, STORE, body, info);
    expect(r).toEqual({ sent: false, reason: 'not_found' });
    expect(sent.length).toBe(0);
  });

  it('an order that has no lines for this store is refused', async () => {
    mockFetch();
    const o = [{ _id: ORDER, userId: 'u1', createdAt: new Date(), sellerOrders: [{ storeId: 'other', items: [] }] }];
    expect(await setup({ orders: o }).svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'not_found' });
  });

  it('a buyer account of another store cannot report into this store', async () => {
    mockFetch();
    await expect(setup().svc.reportPurchase({ userId: 'u1', storeId: 'cccccccccccccccccccccccc' }, STORE, body, info)).rejects.toThrow(/does not match/);
  });

  it('an old order is not reported', async () => {
    mockFetch();
    const o = [{ _id: ORDER, userId: 'u1', createdAt: new Date(Date.now() - 2 * 3600 * 1000), sellerOrders: [{ storeId: STORE, items: [] }] }];
    expect(await setup({ orders: o }).svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'too_old' });
  });

  it('a second call for the same order sends nothing (reload, double tap)', async () => {
    mockFetch();
    expect(await setup({ duplicate: true }).svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'already' });
    expect(sent.length).toBe(0);
  });

  it('a bad request body is refused before anything is read or sent', async () => {
    mockFetch();
    const { svc } = setup();
    expect((await svc.reportPurchase(user, STORE, { ...body, orderIds: [] }, info)).reason).toBe('bad_request');
    expect((await svc.reportPurchase(user, STORE, { ...body, orderIds: ['not-an-id'] }, info)).reason).toBe('bad_request');
    expect((await svc.reportPurchase(user, STORE, { ...body, eventId: 'x y; drop' }, info)).reason).toBe('bad_request');
    expect(sent.length).toBe(0);
  });

  it('a source url that is not this store is not sent to Meta', async () => {
    mockFetch();
    const r = await setup().svc.reportPurchase(user, STORE, { ...body, sourceUrl: 'https://evil.example.com/x' }, info);
    expect(r).toEqual({ sent: false, reason: 'bad_request' });
    expect(sent.length).toBe(0);
  });

  it('a Meta error is recorded, the buyer is not disturbed, and the token never appears in the stored error', async () => {
    mockFetch(false, 'Invalid OAuth access token');
    const { svc, marks } = setup();
    const r = await svc.reportPurchase(user, STORE, body, info);
    expect(r).toEqual({ sent: false, reason: 'failed' });
    const last = marks[marks.length - 1];
    expect(last.status).toBe('failed');
    expect(last.error).toBe('Invalid OAuth access token');
    expect(String(last.error).includes(TOKEN)).toBe(false);
  });

  it('a network failure is recorded as failed, never thrown', async () => {
    (global as any).fetch = async () => { throw new Error('socket hang up'); };
    const { svc, marks } = setup();
    expect(await svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'failed' });
    expect(marks[marks.length - 1].status).toBe('failed');
  });

  it('a guest buyer is matched by the email they gave at checkout', async () => {
    mockFetch();
    await setup({ user: { isGuest: true, contactEmail: 'guest@example.com', email: 'guest-123@guest.local' } }).svc.reportPurchase(user, STORE, body, info);
    const wire = JSON.stringify(sent[0].body);
    expect(wire.includes('guest@example.com')).toBe(false);
    expect(sent[0].body.data[0].user_data.em.length).toBe(1);
  });
});

describe('MetaCapiService settings', () => {
  const owner = () => {
    const s = setup();
    (s.svc as any).r.storeModel.findOne = () => q({ _id: STORE });
    return s;
  };

  it('the saved token is encrypted and decrypts back; the status never contains it', async () => {
    const stored: any = {};
    const { svc } = setup();
    (svc as any).creds = { findOne: () => q(stored.tokenEnc ? { ...stored } : null), updateOne: async (_f: any, u: any) => { Object.assign(stored, u.$set); } };
    (svc as any).events = { find: () => q([]) };
    const res: any = await svc.saveSettings('seller', STORE, { accessToken: TOKEN, enabled: false });
    expect(stored.tokenEnc.includes(TOKEN)).toBe(false);
    expect(decryptCredential(stored.tokenEnc, 'INTEGRATIONS')).toBe(TOKEN);
    expect(JSON.stringify(res).includes(TOKEN)).toBe(false);
    expect(res.data.hasToken).toBe(true);
    expect(res.data.tokenLast4).toBe(TOKEN.slice(-4));
  });

  it('it cannot be switched on without a token, or without a pixel id', async () => {
    const a = owner();
    (a.svc as any).creds = { findOne: () => q(null), updateOne: jest.fn() };
    await expect(a.svc.saveSettings('seller', STORE, { enabled: true })).rejects.toThrow(/token first/);
    const b = setup({ pixel: null });
    (b.svc as any).creds = { findOne: () => q({ tokenEnc: 'x' }), updateOne: jest.fn() };
    await expect(b.svc.saveSettings('seller', STORE, { enabled: true })).rejects.toThrow(/pixel ID first/);
  });

  it('a malformed token or test code is refused', async () => {
    const a = owner();
    await expect(a.svc.saveSettings('seller', STORE, { accessToken: 'short' })).rejects.toThrow(/access token/);
    await expect(a.svc.saveSettings('seller', STORE, { testEventCode: 'bad code!' })).rejects.toThrow(/test event code/);
  });

  it('another seller cannot read or change the settings', async () => {
    const s = setup();
    (s.svc as any).r.storeModel.findOne = () => q(null);
    await expect(s.svc.getStatus('intruder', STORE)).rejects.toThrow(/unauthorized/i);
    await expect(s.svc.saveSettings('intruder', STORE, { enabled: false })).rejects.toThrow(/unauthorized/i);
    await expect(s.svc.clear('intruder', STORE)).rejects.toThrow(/unauthorized/i);
  });
});
