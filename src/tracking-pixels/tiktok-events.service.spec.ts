/* eslint-disable prettier/prettier */
import { TikTokEventsService } from './tiktok-events.service';
import { encryptCredential } from '@/common/credential-encryption.util';

process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY = process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY || 'test-key-for-tiktok-spec-0123456789';

const STORE = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const ORDER = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const TOKEN = 'tt-secret-access-token-1234567890abcdef';

const q = (v: unknown): any => { const o: any = { select: () => o, lean: () => o, sort: () => o, limit: () => o, then: (res: any, rej: any) => Promise.resolve(v).then(res, rej) }; return o; };

function setup(over: { creds?: any; pixel?: any; orders?: any[]; user?: any; duplicate?: boolean } = {}) {
  const created: any[] = []; const marks: any[] = [];
  const creds = { findOne: () => q(over.creds === undefined ? { storeId: STORE, enabled: true, tokenEnc: encryptCredential(TOKEN, 'INTEGRATIONS'), testEventCode: null } : over.creds), updateOne: async () => undefined, deleteOne: async () => undefined };
  const events = {
    create: async (d: any) => { if (over.duplicate) { const e: any = new Error('dup'); e.code = 11000; throw e; } created.push(d); },
    updateOne: async (_f: any, u: any) => { marks.push(u.$set); }, find: () => q([]),
  };
  const orders = over.orders ?? [{
    _id: ORDER, userId: 'u1', orderNumber: 'ORD-1001', currency: 'PKR', createdAt: new Date(), isDelete: false,
    shippingAddress: { recipientName: 'Ali Raza', phoneNumber: '0300 1234567', city: 'Lahore', zipCode: '54000', country: 'PK' },
    sellerOrders: [{ storeId: STORE, items: [{ productId: 'p1', variantId: 'v1', quantity: 2, price: 500, totalPrice: 1000, status: 'processing' }], shippingFee: 0 }],
    totalAmount: 1000, subtotal: 1000,
  }];
  const repos: any = {
    storeModel: { findOne: () => q({ _id: STORE, slug: 'shop', country: 'PK', customDomains: [], customDomainStatus: 'none' }) },
    trackingPixelSettingsModel: { findOne: () => q(over.pixel === undefined ? { tiktokPixelId: 'C4A1B2C3D4E5F6G7H8I9' } : over.pixel) },
    orderModel: { find: () => q(orders) },
    userModel: { findById: () => q(over.user ?? { email: 'ali@example.com', isGuest: false, phone: '0300 1234567', name: 'Ali Raza' }) },
  };
  const svc = new TikTokEventsService({ repositories: repos } as any, creds as any, events as any);
  return { svc, created, marks };
}

const body = { orderIds: [ORDER], eventId: 'ORD-1001', sourceUrl: 'https://shop.solvexo.store/checkout/done', ttp: 'abcdefghij1234567890' };
const user = { userId: 'u1', storeId: STORE };
const info = { ip: '203.0.113.9', userAgent: 'UA/1' };

let sent: any[] = [];
const realFetch = (global as any).fetch;
/** TikTok answers 200 with `code: 0` on success and a non-zero code (and a message) when it refuses an event. */
function mockFetch(reply: { status?: number; json: any } = { json: { code: 0, message: 'OK' } }) {
  sent = [];
  (global as any).fetch = async (url: string, init: any) => { sent.push({ url, init, body: JSON.parse(init.body) }); return { ok: (reply.status ?? 200) < 400, status: reply.status ?? 200, json: async () => reply.json }; };
}

describe('TikTokEventsService.reportPurchase', () => {
  beforeEach(() => { (global as any).fetch = realFetch; });

  it('sends one Purchase to TikTok with the token in a header, the pixel code, the browser event id and only hashed customer details', async () => {
    mockFetch();
    const { svc, created, marks } = setup();
    expect(await svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: true });
    expect(sent.length).toBe(1);
    expect(sent[0].url).toBe('https://business-api.tiktok.com/open_api/v1.3/event/track/');
    expect(sent[0].init.headers['Access-Token']).toBe(TOKEN);
    expect(sent[0].url.includes(TOKEN)).toBe(false); // the token never travels in the url
    const b = sent[0].body;
    expect(b.event_source).toBe('web');
    expect(b.event_source_id).toBe('C4A1B2C3D4E5F6G7H8I9');
    expect(b.test_event_code).toBe(undefined);
    const ev = b.data[0];
    expect(ev.event).toBe('Purchase');
    expect(ev.event_id).toBe('ORD-1001');
    expect(ev.properties.value).toBe(1000);
    expect(ev.properties.currency).toBe('PKR');
    expect(ev.properties.contents).toEqual([{ content_id: 'v1', quantity: 2, price: 500 }]); // the variant id = the catalog item id
    expect(ev.user.ip).toBe('203.0.113.9');
    expect(ev.user.ttp).toBe('abcdefghij1234567890');
    expect(ev.page.url).toBe('https://shop.solvexo.store/checkout/done');
    expect(created[0].event).toBe('TikTokPurchase'); // kept apart from the Meta rows
    expect(marks[marks.length - 1].status).toBe('sent');
    const wire = JSON.stringify(b);
    expect(wire.includes('ali@example.com')).toBe(false);
    expect(wire.includes('Ali Raza')).toBe(false);
    expect(wire.includes('0300')).toBe(false);
  });

  it('adds the test event code only while the seller has one saved', async () => {
    mockFetch();
    const { svc } = setup({ creds: { storeId: STORE, enabled: true, tokenEnc: encryptCredential(TOKEN, 'INTEGRATIONS'), testEventCode: 'TEST42' } });
    await svc.reportPurchase(user, STORE, body, info);
    expect(sent[0].body.test_event_code).toBe('TEST42');
  });

  it('does nothing when the seller has not switched it on, or has no TikTok pixel', async () => {
    mockFetch();
    expect(await setup({ creds: { storeId: STORE, enabled: false, tokenEnc: 'x' } }).svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'off' });
    expect(await setup({ creds: null }).svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'off' });
    expect(await setup({ pixel: null }).svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'off' });
    expect(sent.length).toBe(0);
  });

  it("only the buyer's own, fresh order on the store's own page counts", async () => {
    mockFetch();
    expect(await setup({ orders: [] }).svc.reportPurchase({ userId: 'someone-else', storeId: STORE }, STORE, body, info)).toEqual({ sent: false, reason: 'not_found' });
    const old = [{ _id: ORDER, userId: 'u1', createdAt: new Date(Date.now() - 3 * 3600_000), sellerOrders: [{ storeId: STORE, items: [] }] }];
    expect(await setup({ orders: old }).svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'too_old' });
    expect(await setup().svc.reportPurchase(user, STORE, { ...body, sourceUrl: 'https://evil.example.com/x' }, info)).toEqual({ sent: false, reason: 'bad_request' });
    expect(await setup().svc.reportPurchase(user, STORE, { ...body, orderIds: ['not-an-id'] }, info)).toEqual({ sent: false, reason: 'bad_request' });
    expect(sent.length).toBe(0);
  });

  it('a second report for the same order is refused (reload or double call)', async () => {
    mockFetch();
    expect(await setup({ duplicate: true }).svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'already' });
    expect(sent.length).toBe(0);
  });

  it('records TikTok\'s refusal for the seller and tells the buyer nothing', async () => {
    mockFetch({ json: { code: 40001, message: 'Invalid access token' } });
    const { svc, marks } = setup();
    expect(await svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'failed' });
    expect(marks[marks.length - 1]).toEqual({ status: 'failed', error: 'Invalid access token' });
  });

  it('a 200 answer without code 0 is not counted as delivered', async () => {
    mockFetch({ json: { message: 'something else' } });
    const { svc, marks } = setup();
    expect((await svc.reportPurchase(user, STORE, body, info)).sent).toBe(false);
    expect(marks[marks.length - 1].status).toBe('failed');
  });

  it('a network failure is recorded, not thrown', async () => {
    (global as any).fetch = async () => { throw new Error('socket hang up'); };
    const { svc, marks } = setup();
    expect(await svc.reportPurchase(user, STORE, body, info)).toEqual({ sent: false, reason: 'failed' });
    expect(marks[marks.length - 1].error).toBe('socket hang up');
  });
});
