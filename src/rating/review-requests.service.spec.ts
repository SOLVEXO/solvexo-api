/* eslint-disable prettier/prettier */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'spec-secret';

import { ReviewRequestsService } from './review-requests.service';
import { resolveAutoReview, validateAutoReviewPatch } from './review-auto.util';
import { signReviewOrderToken, signReviewStopToken, verifyReviewOrderToken, verifyReviewStopToken } from './review-link-token.util';
import { FakeModel } from '../digital-access/testing/fake-db.kit-spec';

const DAY = 24 * 3600 * 1000;
const NOW = new Date('2026-10-20T12:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);
const S = 'a'.repeat(24);
const O = 'b'.repeat(24);
const U = 'c'.repeat(24);

/** A request store that behaves enough like Mongo for the engine's own calls. */
function setup(over: { order?: any; user?: any; auto?: any; whatsapp?: boolean; sms?: boolean; review?: any; mail?: 'sent' | 'failed' } = {}) {
  const sent: any[] = [];
  const whatsapp: any[] = [];
  const texts: any[] = [];
  const requestModel: any = new FakeModel({ deliveries: [] });
  const settingsModel: any = new FakeModel();
  settingsModel.rows.push({ _id: 'x', storeId: S, auto: { enabled: true, enabledAt: daysAgo(20), ...(over.auto ?? {}) } });
  const order = {
    _id: O, isDelete: false, orderNumber: 1001, userId: U, shippingAddress: { recipientName: 'Ayesha', phoneNumber: '03001234567' },
    sellerOrders: [{ storeId: S, status: 'delivered', deliveredAt: daysAgo(4), items: [{ productId: 'd'.repeat(24), name: 'Tee', status: 'delivered' }] }],
    ...(over.order ?? {}),
  };
  const chain = (value: any) => { const q: any = { select: () => q, sort: () => q, skip: () => q, limit: () => q, lean: async () => value }; return q; };
  const repos: any = {
    orderModel: { find: () => chain([order]), findOne: () => chain(order) },
    bookingModel: { find: () => chain([]) },
    saleModel: { find: () => chain([]) },
    userModel: { findById: () => chain(over.user ?? { name: 'Ayesha', email: 'a@x.com', isGuest: false }) },
    ratingModel: { findOne: () => chain(over.review ?? null), find: () => chain([]) },
    storeModel: { findById: () => chain({ name: 'Amara', slug: 'amara' }) },
    storePageModel: { findOne: () => chain({ status: 'published' }) },
    storeNotificationSettingsModel: { findOne: () => chain(null), find: () => chain([]) },
    storeIntegrationModel: { findOne: () => chain(over.whatsapp ? { config: { notifications: { review_request: { enabled: true } } } } : null) },
  };
  const notifications: any = {
    sendCustomerEmail: async (args: any) => { sent.push(args); return over.mail ?? 'sent'; },
    sendWhatsAppNow: async (args: any) => { whatsapp.push(args); return true; },
  };
  const sms: any = { activeConfig: async () => (over.sms ? { dailyLimit: 10 } : null), sendTransactional: async (_s: string, to: string, text: string) => { texts.push({ to, text }); return { success: true }; } };
  const svc = new ReviewRequestsService({ repositories: repos } as any, {} as any, notifications, requestModel, settingsModel, sms);
  return { svc, sent, whatsapp, texts, requestModel };
}

describe('review request engine', () => {
  it('collects a delivered order once, sends the no-login link and plans a reminder', async () => {
    const f = setup();
    const first = await f.svc.run(NOW);
    expect(first.sent).toBe(1);
    expect(f.sent[0].to).toBe('a@x.com');
    expect(f.sent[0].vars.reviewUrl).toContain('/review?o=');
    expect(f.sent[0].extraHtml).toContain('/api/public/review-requests/stop/');
    const again = await f.svc.run(NOW);
    expect(again.collected).toBe(0);
    expect(f.sent.length).toBe(1);
  });

  it('uses every channel the store has, with the same link', async () => {
    const f = setup({ whatsapp: true, sms: true });
    await f.svc.run(NOW);
    expect(f.sent.length).toBe(1);
    expect(f.whatsapp.length).toBe(1);
    expect(f.texts.length).toBe(1);
    expect(f.texts[0].text).toContain(f.whatsapp[0].vars.review_url);
  });

  it('writes to a guest at their real address, never the synthetic login', async () => {
    const f = setup({ user: { name: 'G', email: 'guest-1@guest.local', contactEmail: 'real@x.com', isGuest: true } });
    await f.svc.run(NOW);
    expect(f.sent[0].to).toBe('real@x.com');
  });

  it('asks nothing for a refunded order or an already reviewed one', async () => {
    const refunded = setup({ order: { paymentStatus: 'refunded' } });
    await refunded.svc.run(NOW);
    expect(refunded.sent.length).toBe(0);
    const reviewed = setup({ review: { _id: 'r1' } });
    await reviewed.svc.run(NOW);
    expect(reviewed.sent.length).toBe(0);
  });

  it('reminds once, then never again', async () => {
    const f = setup();
    await f.svc.run(NOW);
    const later = new Date(NOW.getTime() + 6 * DAY);
    expect((await f.svc.run(later)).reminded).toBe(1);
    expect((await f.svc.run(new Date(NOW.getTime() + 20 * DAY))).reminded).toBe(0);
    expect(f.sent.length).toBe(2);
  });

  it('waits for the delay, including delays longer than ten days', async () => {
    const f = setup({ auto: { delayDays: 14 } });
    await f.svc.run(NOW);
    expect(f.sent.length).toBe(0);
    await f.svc.run(new Date(NOW.getTime() + 11 * DAY));
    expect(f.sent.length).toBe(1);
  });

  it('does nothing while switched off', async () => {
    const f = setup({ auto: { enabled: false } });
    await f.svc.run(NOW);
    expect(f.sent.length).toBe(0);
  });
});

describe('automatic review settings and tokens', () => {
  it('keeps a store that had the old email on, and its delay', () => {
    const s = resolveAutoReview(null, { enabled: true, delayDays: 7 });
    expect(s.enabled).toBe(true);
    expect(s.delayDays).toBe(7);
    expect(resolveAutoReview({ enabled: false }, { enabled: true }).enabled).toBe(false);
  });
  it('rejects values out of range', () => {
    expect(() => validateAutoReviewPatch({ delayDays: 0 })).toThrow('Days before asking');
    expect(() => validateAutoReviewPatch({ enabled: 'yes' })).toThrow('true or false');
  });
  it('tokens keep their kind and cannot be swapped', () => {
    expect(verifyReviewOrderToken(signReviewOrderToken(O, S, 1, 'booking'))?.kind).toBe('booking');
    expect(verifyReviewOrderToken(signReviewOrderToken(O, S))?.kind).toBe('order');
    expect(verifyReviewOrderToken(signReviewStopToken(O))).toBe(null);
    expect(verifyReviewStopToken(signReviewStopToken(O))).toBe(O);
  });
});
