/* eslint-disable prettier/prettier */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-flows-spec';
import { FakeModel } from '../digital-access/testing/fake-db.kit-spec';
import { MarketingFlowsService } from './marketing-flows.service';

const T0 = new Date(Date.now() - 3_600_000); // the flow was switched on an hour ago
const AFTER = new Date(Date.now() - 1_800_000); // a person who joined after that
const BEFORE = new Date(Date.now() - 86_400_000); // and one who joined long before

/** The kit's models are promises; the real ones also allow `.lean()` on findOneAndUpdate, and deleteOne exists. */
function patch(m: FakeModel) {
  const orig = FakeModel.prototype.findOneAndUpdate;
  (m as any).findOneAndUpdate = (f: any, u: any, o: any) => { const p: any = orig.call(m, f, u, o); p.lean = () => p; return p; };
  (m as any).deleteOne = async (f: any) => { const i = m.rows.findIndex((r) => Object.entries(f).every(([k, v]) => String(r[k]) === String(v))); if (i >= 0) m.rows.splice(i, 1); };
  return m;
}

function setup(opts: { room?: number; segment?: { emails: string[] } | null; sendOk?: boolean } = {}) {
  const flows = patch(new FakeModel());
  const runs = patch(new FakeModel()); (runs as any).unique = ['flowId', 'refKey'];
  const logs = patch(new FakeModel()); (logs as any).unique = ['email', 'refKey'];
  const subs = new FakeModel();
  const orders = new FakeModel();
  const users = new FakeModel();
  const stores = new FakeModel();
  const checkouts = new FakeModel();
  stores.rows.push({ _id: 's1', name: 'Shop', slug: 'shop', contactEmail: 'owner@shop.test', isDelete: false });
  const sent: { to: string; subject: string; headers: any }[] = [];
  const email = { sendMail: async (to: string, subject: string, _h: string, _r: any, headers: any) => { if (opts.sendOk === false) return false; sent.push({ to, subject, headers }); return true; } };
  let room = opts.room ?? 100;
  const ent = { getEmailRoom: async () => room, assertFeatureAllowed: async () => undefined };
  const segs = { resolveMembers: async () => (opts.segment === undefined ? null : opts.segment ? { ids: new Set<string>(), emails: new Set(opts.segment.emails) } : null) };
  const db: any = { repositories: { storeModel: stores, newsletterSubscriberModel: subs, orderModel: orders, userModel: users, checkoutModel: checkouts, automationSendLogModel: logs, couponModel: new FakeModel() } };
  const svc = new MarketingFlowsService(flows as any, runs as any, db, email as any, ent as any, segs as any);
  return { svc, flows, runs, logs, subs, orders, users, checkouts, sent, setRoom: (n: number) => { room = n; } };
}

const UID = '64b7f0f0f0f0f0f0f0f0f0a1';
const em = (id: string, subject = 'Hello {{customerName}}') => ({ id, type: 'email', subject, message: 'Welcome to {{storeName}}', discountCode: null, ctaLabel: 'Shop now' });
const wait = (id: string, amount = 1, unit = 'days') => ({ id, type: 'wait', amount, unit });

function addFlow(t: ReturnType<typeof setup>, steps: any[], over: any = {}) {
  return t.flows.create({ storeId: 's1', name: 'F', status: 'active', trigger: 'subscribed', steps, activatedAt: T0, enrollCursor: T0, sentCount: 0, ...over });
}
function addSub(t: ReturnType<typeof setup>, email: string, when: Date, over: any = {}) {
  t.subs.rows.push({ _id: `sub-${email}`, storeId: 's1', email, isActive: true, unsubscribeToken: `tok-${email}`, consentAt: when, createdAt: when, updatedAt: when, ...over });
}

describe('MarketingFlowsService engine', () => {
  it('enrols only people who subscribed after the flow was switched on, once, and sends the first email with an unsubscribe header', async () => {
    const t = setup();
    await addFlow(t, [em('aaaaaaa1')]);
    addSub(t, 'new@x.test', AFTER);
    addSub(t, 'old@x.test', BEFORE, { updatedAt: AFTER }); // edited recently, but joined long ago: must not enter
    const r1 = await t.svc.tick();
    expect(r1.enrolled).toBe(1);
    expect(r1.sent).toBe(1);
    expect(t.sent.length).toBe(1);
    expect(t.sent[0].to).toBe('new@x.test');
    expect(!!t.sent[0].headers && !!t.sent[0].headers['List-Unsubscribe']).toBe(true);
    expect(t.runs.rows.length).toBe(1);
    expect(t.runs.rows[0].status).toBe('completed');
    expect(t.logs.rows[0].type).toBe('flow');
    expect(t.logs.rows[0].delivered).toBe(true);
    expect(t.flows.rows[0].sentCount).toBe(1);
    const r2 = await t.svc.tick(); // nothing new, nothing is sent twice
    expect(r2.enrolled).toBe(0);
    expect(r2.sent).toBe(0);
    expect(t.sent.length).toBe(1);
  });

  it('a wait step holds the person until it is due, then the next email goes out', async () => {
    const t = setup();
    await addFlow(t, [em('aaaaaaa1'), wait('bbbbbbb1', 1, 'days'), em('ccccccc1', 'Second')]);
    addSub(t, 'a@x.test', AFTER);
    await t.svc.tick();
    expect(t.sent.map((s) => s.subject)).toEqual(['Hello there']);
    const run = t.runs.rows[0];
    expect(run.status).toBe('active');
    expect(run.stepIndex).toBe(2);
    expect(new Date(run.nextRunAt).getTime() > Date.now() + 23 * 3_600_000).toBe(true);
    await t.svc.tick();
    expect(t.sent.length).toBe(1); // not due yet
    run.nextRunAt = new Date(Date.now() - 1000);
    await t.svc.tick();
    expect(t.sent.map((s) => s.subject)).toEqual(['Hello there', 'Second']);
    expect(run.status).toBe('completed');
  });

  it('a person who unsubscribes in the middle leaves the flow and gets nothing more', async () => {
    const t = setup();
    await addFlow(t, [em('aaaaaaa1'), wait('bbbbbbb1', 1, 'hours'), em('ccccccc1', 'Second')]);
    addSub(t, 'a@x.test', AFTER);
    await t.svc.tick();
    t.subs.rows[0].isActive = false;
    t.runs.rows[0].nextRunAt = new Date(Date.now() - 1000);
    await t.svc.tick();
    expect(t.sent.length).toBe(1);
    expect(t.runs.rows[0].status).toBe('exited');
    expect(t.runs.rows[0].exitReason).toBe('unsubscribed');
  });

  it('a condition step lets only the right people through', async () => {
    const stay = setup({ segment: { emails: ['a@x.test'] } });
    await addFlow(stay, [{ id: 'cccccc01', type: 'condition', segmentId: '64b7f0f0f0f0f0f0f0f0f0f0', mode: 'in' }, em('aaaaaaa1')]);
    addSub(stay, 'a@x.test', AFTER); addSub(stay, 'b@x.test', AFTER);
    await stay.svc.tick();
    expect(stay.sent.map((s) => s.to)).toEqual(['a@x.test']);
    const gone = stay.runs.rows.find((r) => r.email === 'b@x.test');
    expect(gone.status).toBe('exited');
    expect(gone.exitReason).toBe('condition');

    const inverse = setup({ segment: { emails: ['a@x.test'] } });
    await addFlow(inverse, [{ id: 'cccccc01', type: 'condition', segmentId: '64b7f0f0f0f0f0f0f0f0f0f0', mode: 'not_in' }, em('aaaaaaa1')]);
    addSub(inverse, 'a@x.test', AFTER); addSub(inverse, 'b@x.test', AFTER);
    await inverse.svc.tick();
    expect(inverse.sent.map((s) => s.to)).toEqual(['b@x.test']);
  });

  it('a deleted segment ends the run instead of mailing everyone', async () => {
    const t = setup({ segment: null });
    await addFlow(t, [{ id: 'cccccc01', type: 'condition', segmentId: '64b7f0f0f0f0f0f0f0f0f0f0', mode: 'in' }, em('aaaaaaa1')]);
    addSub(t, 'a@x.test', AFTER);
    await t.svc.tick();
    expect(t.sent.length).toBe(0);
    expect(t.runs.rows[0].exitReason).toBe('segment_missing');
  });

  it('stops at the plan allowance and keeps the person for later', async () => {
    const t = setup({ room: 0 });
    await addFlow(t, [em('aaaaaaa1')]);
    addSub(t, 'a@x.test', AFTER);
    await t.svc.tick();
    expect(t.sent.length).toBe(0);
    expect(t.logs.rows.length).toBe(0);
    const run = t.runs.rows[0];
    expect(run.status).toBe('active');
    expect(run.stepIndex).toBe(0);
    expect(new Date(run.nextRunAt).getTime() > Date.now()).toBe(true);
    t.setRoom(10); run.nextRunAt = new Date(Date.now() - 1000);
    await t.svc.tick();
    expect(t.sent.length).toBe(1);
  });

  it('a paused flow does not move anyone and loses nobody', async () => {
    const t = setup();
    await addFlow(t, [em('aaaaaaa1')], { status: 'paused' });
    t.runs.rows.push({ _id: 'r1', flowId: t.flows.rows[0]._id, storeId: 's1', email: 'a@x.test', stepIndex: 0, nextRunAt: new Date(Date.now() - 1000), status: 'active', refKey: 'sub:a@x.test' });
    await t.svc.tick();
    expect(t.sent.length).toBe(0);
    expect(t.runs.rows[0].status).toBe('active');
  });

  it('a step already sent (crash between send and save) is not sent again', async () => {
    const t = setup();
    await addFlow(t, [em('aaaaaaa1'), em('ddddddd1', 'Second')]);
    addSub(t, 'a@x.test', AFTER);
    t.runs.rows.push({ _id: 'r1', flowId: t.flows.rows[0]._id, storeId: 's1', email: 'a@x.test', stepIndex: 0, nextRunAt: new Date(Date.now() - 1000), status: 'active', refKey: 'sub:a@x.test' });
    t.logs.rows.push({ _id: 'l1', storeId: 's1', type: 'flow', email: 'a@x.test', refKey: 'flow:r1:aaaaaaa1', delivered: true });
    await t.svc.tick();
    expect(t.sent.map((s) => s.subject)).toEqual(['Second']);
  });

  it('a failed send leaves no claim behind and is retried later', async () => {
    const t = setup({ sendOk: false });
    await addFlow(t, [em('aaaaaaa1')]);
    addSub(t, 'a@x.test', AFTER);
    await t.svc.tick();
    expect(t.logs.rows.length).toBe(0);
    const run = t.runs.rows[0];
    expect(run.status).toBe('active');
    expect(run.stepIndex).toBe(0);
    expect(new Date(run.nextRunAt).getTime() > Date.now()).toBe(true);
  });

  it('order triggers: first_order enters a first-time buyer only; order_placed enters every order once', async () => {
    const mk = (trigger: string) => {
      const t = setup();
      t.users.rows.push({ _id: UID, email: 'buyer@x.test', name: 'Bea' });
      t.orders.rows.push({ _id: 'o1', userId: UID, orderNumber: '1001', isDelete: false, createdAt: new Date(Date.now() - 1_200_000), sellerOrders: [{ storeId: 's1', status: 'pending' }] });
      t.orders.rows.push({ _id: 'o2', userId: UID, orderNumber: '1002', isDelete: false, createdAt: new Date(Date.now() - 600_000), sellerOrders: [{ storeId: 's1', status: 'pending' }] });
      addSub(t, 'buyer@x.test', BEFORE);
      return t;
    };
    const first = mk('first_order');
    await addFlow(first, [em('aaaaaaa1')], { trigger: 'first_order' });
    await first.svc.tick();
    expect(first.runs.rows.length).toBe(1);
    expect(first.runs.rows[0].orderNumber).toBe('#1001');
    await first.svc.tick();
    expect(first.runs.rows.length).toBe(1);

    const every = mk('order_placed');
    await addFlow(every, [em('aaaaaaa1')], { trigger: 'order_placed' });
    await every.svc.tick();
    expect(every.runs.rows.length).toBe(2);
    await every.svc.tick();
    expect(every.runs.rows.length).toBe(2);
  });

  it('abandoned cart: an idle cart of this store enters once; a fresh cart, another store, or one from before activation does not', async () => {
    const t = setup();
    t.users.rows.push({ _id: UID, email: 'shopper@x.test', name: 'Sam' });
    const idle = new Date(Date.now() - 1_800_000 * 2); // 1 h idle is the minimum
    const mkCart = (id: string, over: any = {}) => t.checkouts.rows.push({ _id: id, userId: UID, isDelete: false, status: 'pending', recoveredAt: null, items: [{ storeId: 's1' }], createdAt: AFTER, updatedAt: idle, ...over });
    mkCart('c1');
    mkCart('c2', { updatedAt: new Date(Date.now() - 600_000) }); // still being edited
    mkCart('c3', { items: [{ storeId: 's2' }] });
    mkCart('c4', { createdAt: BEFORE, updatedAt: new Date(Date.now() - 2_400_000) }); // started before the flow was switched on
    addSub(t, 'shopper@x.test', BEFORE);
    await addFlow(t, [em('aaaaaaa1', 'You left something')], { trigger: 'abandoned_cart', exitOnOrder: true });
    await t.svc.tick();
    expect(t.runs.rows.map((r) => r.refKey)).toEqual(['checkout:c1']);
    expect(t.sent.map((s) => s.subject)).toEqual(['You left something']);
    await t.svc.tick();
    expect(t.runs.rows.length).toBe(1);
    expect(t.sent.length).toBe(1);
  });

  it('exit on order: a person who buys after entering is dropped before the next email', async () => {
    const t = setup();
    t.users.rows.push({ _id: UID, email: 'shopper@x.test', name: 'Sam' });
    addSub(t, 'shopper@x.test', AFTER);
    await addFlow(t, [wait('bbbbbbb1', 1, 'days'), em('aaaaaaa1')], { exitOnOrder: true });
    await t.svc.tick();
    expect(t.runs.rows[0].status).toBe('active');
    t.runs.rows[0].userId = UID;
    t.runs.rows[0].nextRunAt = new Date(Date.now() - 1000);
    t.orders.rows.push({ _id: 'o9', userId: UID, orderNumber: '1009', isDelete: false, createdAt: new Date(), sellerOrders: [{ storeId: 's1', status: 'pending' }] });
    await t.svc.tick();
    expect(t.sent.length).toBe(0);
    expect(t.runs.rows[0].status).toBe('exited');
    expect(t.runs.rows[0].exitReason).toBe('ordered');
  });

  it('without exitOnOrder the same buyer still gets the email', async () => {
    const t = setup();
    t.users.rows.push({ _id: UID, email: 'shopper@x.test', name: 'Sam' });
    addSub(t, 'shopper@x.test', AFTER);
    await addFlow(t, [wait('bbbbbbb1', 1, 'days'), em('aaaaaaa1')], { exitOnOrder: false });
    await t.svc.tick();
    t.runs.rows[0].userId = UID;
    t.runs.rows[0].nextRunAt = new Date(Date.now() - 1000);
    t.orders.rows.push({ _id: 'o9', userId: UID, orderNumber: '1009', isDelete: false, createdAt: new Date(), sellerOrders: [{ storeId: 's1', status: 'pending' }] });
    await t.svc.tick();
    expect(t.sent.length).toBe(1);
  });

  it('a buyer who is not subscribed enters but is never mailed', async () => {
    const t = setup();
    t.users.rows.push({ _id: UID, email: 'buyer@x.test', name: 'Bea' });
    t.orders.rows.push({ _id: 'o1', userId: UID, orderNumber: '1001', isDelete: false, createdAt: new Date(Date.now() - 600_000), sellerOrders: [{ storeId: 's1', status: 'pending' }] });
    await addFlow(t, [em('aaaaaaa1')], { trigger: 'order_placed' });
    await t.svc.tick();
    expect(t.sent.length).toBe(0);
    expect(t.runs.rows[0].exitReason).toBe('unsubscribed');
  });
});
