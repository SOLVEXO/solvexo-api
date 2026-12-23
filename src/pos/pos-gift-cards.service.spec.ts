/* eslint-disable prettier/prettier */
import { PosGiftCardsService } from './pos-gift-cards.service';
import { PosPromotionsService } from './pos-promotions.service';

// Tiny in-memory stand-ins for the two Mongo models the service touches (no database, as the unit rules require).
function fakeModels() {
  const cards: any[] = []; const tx: any[] = []; let id = 0;
  const match = (d: any, f: any) => Object.entries(f).every(([k, v]: any) => {
    if (k === '$or') return v.some((o: any) => match(d, o));
    if (v && typeof v === 'object' && '$gte' in v) return d[k] >= v.$gte;
    if (v && typeof v === 'object' && '$gt' in v) return (d[k] ?? 0) > v.$gt || (v.$gt instanceof Date && d[k] == null);
    return d[k] === v || (v === null && d[k] == null);
  });
  const lean = (x: any) => ({ lean: async () => x, select() { return this; } });
  return {
    cards, tx,
    giftCardModel: {
      create: async (d: any) => { if (cards.some((c) => c.storeId === d.storeId && c.code === d.code)) throw Object.assign(new Error('dup'), { code: 11000 }); const c = { _id: `c${++id}`, expiresAt: null, isDelete: false, ...d }; cards.push(c); return c; },
      findOne: (f: any) => lean(cards.find((c) => match(c, f)) ?? null),
      findById: (i: any) => lean(cards.find((c) => c._id === i) ?? null),
      findOneAndUpdate: async (f: any, u: any) => { const c = cards.find((x) => (f._id ? x._id === f._id : match(x, f))); if (!c) return null; c.balance += u.$inc.balance; return c; },
    },
    giftCardTransactionModel: { create: async (d: any) => { tx.push(d); return d; }, findOne: (f: any) => lean(tx.find((t) => match(t, f)) ?? null) },
    storeModel: { findOne: () => lean({ _id: 's1', baseCurrency: 'PKR' }) },
  };
}

describe('PosGiftCardsService (L5)', () => {
  const req = { user: { userId: 'u', posDevice: { storeId: 's1' } } };
  const make = () => { const m = fakeModels(); const svc = new PosGiftCardsService({ repositories: m } as any, { roleOf: async () => ({ role: 'cashier', employeeId: 'e1' }) } as any); return { m, svc }; };

  it('sells, tops up, redeems and never goes negative; replays are idempotent', async () => {
    const { m, svc } = make();
    const sold: any = await svc.sell(req, 's1', { amount: 1000, ref: 'r1' });
    const code = sold.data.code;
    expect(sold.data.balance).toBe(1000);
    expect((await svc.sell(req, 's1', { amount: 1000, ref: 'r1' }) as any).data.replayed).toBe(true);
    expect(m.cards).toHaveLength(1);
    expect((await svc.topUp(req, 's1', { code, amount: 500, ref: 't1' }) as any).data.balance).toBe(1500);
    expect((await svc.topUp(req, 's1', { code, amount: 500, ref: 't1' }) as any).data.replayed).toBe(true);
    const r1: any = await svc.redeem(req, 's1', { code, amount: 400, saleRef: 'sale1' });
    expect(r1.data.balance).toBe(1100);
    expect((await svc.redeem(req, 's1', { code, amount: 400, saleRef: 'sale1' }) as any).data.replayed).toBe(true);
    expect(m.cards[0].balance).toBe(1100);
    await expect(svc.redeem(req, 's1', { code, amount: 5000, saleRef: 'sale2' })).rejects.toMatchObject({ response: { code: 'GIFT_CARD_INSUFFICIENT' } });
    // reversing gives it back exactly once
    expect((await svc.reverse(req, 's1', { saleRef: 'sale1' }) as any).data.balance).toBe(1500);
    expect((await svc.reverse(req, 's1', { saleRef: 'sale1' }) as any).data.replayed).toBe(true);
    expect(m.cards[0].balance).toBe(1500);
  });

  it('activates a pre-printed card once, rejects bad amounts and unknown cards', async () => {
    const { svc } = make();
    expect((await svc.sell(req, 's1', { amount: 200, code: 'abc-1234' }) as any).data.code).toBe('ABC-1234');
    await expect(svc.sell(req, 's1', { amount: 200, code: 'ABC-1234' })).rejects.toMatchObject({ response: { code: 'GIFT_CARD_CODE_EXISTS' } });
    await expect(svc.sell(req, 's1', { amount: -5 })).rejects.toMatchObject({ response: { code: 'GIFT_CARD_BAD_AMOUNT' } });
    await expect(svc.balance(req, 's1', 'NOPE')).rejects.toMatchObject({ response: { code: 'GIFT_CARD_NOT_FOUND' } });
  });

  it('refuses another store\'s device', async () => {
    const { svc } = make();
    await expect(svc.balance({ user: { posDevice: { storeId: 'other' } } }, 's1', 'X')).rejects.toMatchObject({ response: { code: 'POS_WRONG_STORE' } });
  });
});

describe('PosPromotionsService (L5)', () => {
  it('shapes kinds and returns tombstones for paused/deleted ones', async () => {
    const rows = [
      { _id: 'a', name: '10% off', discountType: 'percentage', discountValue: 10, target: 'store', isActive: true, isDelete: false, updatedAt: new Date(1) },
      { _id: 'b', name: 'Tiers', discountType: 'percentage', discountValue: 0, target: 'products', productIds: ['p1'], pos: { kind: 'quantity_tier', tiers: [{ minQty: 3, percent: 10 }], exclusive: true }, isActive: true, isDelete: false, updatedAt: new Date(2) },
      { _id: 'c', name: 'Old', discountType: 'bogo', discountValue: 0, target: 'store', isActive: false, isDelete: false, updatedAt: new Date(3) },
      { _id: 'd', name: 'Ship', discountType: 'free_shipping', discountValue: 0, target: 'store', isActive: true, isDelete: false, updatedAt: new Date(4) },
    ];
    const svc = new PosPromotionsService({ repositories: { posSettingsModel: { findOne: () => ({ select: () => ({ lean: async () => ({ promotionPolicy: { maxDiscountPercent: 30 } }) }) }) }, automaticDiscountModel: { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => rows }) }) }) } } } as any);
    const out: any = await svc.sync({ user: {} }, 's1', {});
    expect(out.data.items.map((i: any) => [i.id, i.kind])).toEqual([['a', 'percentage'], ['b', 'quantity_tier']]);
    expect(out.data.items[1].exclusive).toBe(true);
    expect(out.data.removedIds).toEqual(['c']);
    expect(out.data.policy.maxDiscountPercent).toBe(30);
  });
});
