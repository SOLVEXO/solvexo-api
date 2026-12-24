/* eslint-disable prettier/prettier */
import { StoreReviewsService } from './store-reviews.service';
import { signReviewOrderToken } from './review-link-token.util';
import { reviewUploadFolder } from './review-link-submit.util';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-review-links';

const S = 'a'.repeat(24);
const OWNER = 'seller1';
const P1 = '1'.repeat(24);
const P2 = '2'.repeat(24);
const O1 = '9'.repeat(24);

const chain = (value: any) => { const c: any = { select: () => c, sort: () => c, limit: () => c, lean: async () => value }; return c; };
const msg = async (p: Promise<unknown>): Promise<string> => { try { await p; return ''; } catch (e: any) { return String(e?.message ?? e); } };

/** Plain fakes (no jest API). */
function setup(opts: { form?: any; order?: any; products?: any[]; recentLinkReviews?: number; createError?: any } = {}) {
  const created: any[] = [];
  const notified: any[] = [];
  const saved: any[] = [];
  const products = opts.products ?? [{ _id: P1, name: 'Tee', images: ['t.jpg'] }, { _id: P2, name: 'Mug', images: [] }];
  const repos: any = {
    storeModel: {
      findOne: () => chain({ _id: S, name: 'Amara', sellerId: OWNER, slug: 'amara', primaryDomain: null }),
      findById: async () => ({ _id: S, isDelete: false, sellerId: OWNER, slug: 'amara', primaryDomain: null }),
    },
    productModel: {
      find: () => chain(products),
      findOne: (q: any) => chain(products.find((p) => String(p._id) === String(q._id)) ?? null),
    },
    orderModel: { findOne: () => chain(opts.order ?? null) },
    userModel: { findById: () => chain({ name: 'Bilal' }) },
    ratingModel: {
      countDocuments: async () => opts.recentLinkReviews ?? 0,
      find: () => chain([]),
      create: async (d: any) => { if (opts.createError) throw opts.createError; created.push(d); return { _id: 'R1', ...d }; },
    },
  };
  const settingsModel: any = {
    findOne: () => chain(opts.form ?? null),
    findOneAndUpdate: async (f: any, u: any) => { saved.push(u.$set); return {}; },
  };
  const notifications: any = { notify: async (n: any) => { notified.push(n); } };
  const svc = new StoreReviewsService({ repositories: repos } as any, settingsModel, notifications, undefined);
  return { svc, created, notified, saved };
}

const base = { name: 'Ayesha', contact: 'ayesha@x.com', rating: 5, comment: 'Great shop' };

describe('StoreReviewsService.submit', () => {
  it('stores a store review as PENDING with no account and tells the seller', async () => {
    const { svc, created, notified } = setup();
    const r: any = await svc.submit(S, { ...base } as any);
    expect(r.success).toBe(true);
    expect(created.length).toBe(1);
    const d = created[0];
    expect(d.kind).toBe('store');
    expect(d.source).toBe('link');
    expect(d.status).toBe('pending');
    expect(d.userId).toBe(null);
    expect(d.productId).toBe(null);
    expect(d.isVerifiedPurchase).toBe(false);
    expect(d.reviewerName).toBe('Ayesha');
    expect(d.reviewerContact).toBe('ayesha@x.com');
    expect(d.contactKey).toBe('e:ayesha@x.com');
    expect(d.comments[0].text).toBe('Great shop');
    expect(notified.length).toBe(1);
    expect(notified[0].recipientId).toBe(OWNER);
    expect(notified[0].data.link).toBe(`/store/${S}/reviews`);
  });

  it('a review of a product is kind "product"', async () => {
    const { svc, created } = setup();
    await svc.submit(S, { ...base, productId: P1 } as any);
    expect(created[0].kind).toBe('product');
    expect(created[0].productId).toBe(P1);
  });

  it('ignores the product when the seller switched the product list off', async () => {
    const { svc, created } = setup({ form: { askProduct: false } });
    await svc.submit(S, { ...base, productId: P1 } as any);
    expect(created[0].kind).toBe('store');
  });

  it('refuses a product that is not in this store', async () => {
    const { svc } = setup();
    expect(await msg(svc.submit(S, { ...base, productId: '3'.repeat(24) } as any))).toContain('product');
  });

  it('a filled honeypot stores nothing and says thank you', async () => {
    const { svc, created, notified } = setup();
    const r: any = await svc.submit(S, { ...base, website: 'http://spam' } as any);
    expect(r.success).toBe(true);
    expect(created.length).toBe(0);
    expect(notified.length).toBe(0);
  });

  it('is closed when the seller switched the link off', async () => {
    const { svc, created } = setup({ form: { enabled: false } });
    expect(await msg(svc.submit(S, { ...base } as any))).toContain('not collecting');
    expect(created.length).toBe(0);
  });

  it('slows down a flood into one store', async () => {
    const { svc, created } = setup({ recentLinkReviews: 100 });
    expect(await msg(svc.submit(S, { ...base } as any))).toContain('Too many');
    expect(created.length).toBe(0);
  });

  it('a second review from the same contact is a conflict', async () => {
    const { svc } = setup({ createError: { code: 11000 } });
    expect(await msg(svc.submit(S, { ...base } as any))).toContain('already reviewed this store');
    const again = setup({ createError: { code: 11000 } });
    expect(await msg(again.svc.submit(S, { ...base, productId: P1 } as any))).toContain('already reviewed this product');
  });

  it('answers with the seller\'s own thank-you text and redirect', async () => {
    const { svc } = setup({ form: { thankYouTitle: 'Shukriya', thankYouText: 'Review mil gaya', redirectUrl: 'https://amara.solvexo.store/' } });
    const r: any = await svc.submit(S, { ...base } as any);
    expect(r.data.thankYouTitle).toBe('Shukriya');
    expect(r.data.redirectUrl).toBe('https://amara.solvexo.store/');
  });

  describe('with an order link', () => {
    const order = (status = 'delivered') => ({ userId: 'U1', sellerOrders: [{ storeId: S, items: [{ productId: P1, status }, { productId: P2, status: 'shipped' }] }] });

    it('marks a delivered product "Verified purchase" and needs no contact', async () => {
      const { svc, created } = setup({ order: order() });
      const token = signReviewOrderToken(O1, S);
      await svc.submit(S, { rating: 4, productId: P1, orderToken: token } as any);
      const d = created[0];
      expect(d.source).toBe('order_link');
      expect(d.orderId).toBe(O1);
      expect(d.isVerifiedPurchase).toBe(true);
      expect(d.reviewerName).toBe('Bilal');
      expect(d.reviewerContact).toBe(null);
      expect(d.contactKey).toBe(`order:${O1}:${P1}`);
      expect(d.status).toBe('pending');
    });

    it('is not verified until the item is delivered', async () => {
      const { svc, created } = setup({ order: order('shipped') });
      await svc.submit(S, { rating: 4, productId: P1, orderToken: signReviewOrderToken(O1, S) } as any);
      expect(created[0].isVerifiedPurchase).toBe(false);
    });

    it('refuses a product that is not in the order', async () => {
      const { svc } = setup({ order: order(), products: [{ _id: P1, name: 'Tee' }, { _id: '4'.repeat(24), name: 'Other' }] });
      expect(await msg(svc.submit(S, { rating: 4, productId: '4'.repeat(24), orderToken: signReviewOrderToken(O1, S) } as any))).toContain('not in this order');
    });

    it('refuses a link made for another store, or a forged one', async () => {
      const { svc, created } = setup({ order: order() });
      expect(await msg(svc.submit(S, { rating: 4, orderToken: signReviewOrderToken(O1, 'b'.repeat(24)) } as any))).toContain('not valid');
      expect(await msg(svc.submit(S, { rating: 4, orderToken: 'forged.token' } as any))).toContain('not valid');
      expect(created.length).toBe(0);
    });
  });
});

describe('StoreReviewsService (seller side)', () => {
  it('shows the defaults and the common link when nothing was saved', async () => {
    const { svc } = setup();
    const r: any = await svc.getSettings(S, OWNER);
    expect(r.data.link.url).toBe('https://amara.solvexo.store/review');
    expect(r.data.form.enabled).toBe(true);
    expect(r.data.form.contactMode).toBe('either');
  });

  it('saves only what was sent', async () => {
    const { svc, saved } = setup();
    const r: any = await svc.saveSettings(S, OWNER, { buttonText: 'Send it', askPhotos: false });
    expect(saved.length).toBe(1);
    expect(saved[0].buttonText).toBe('Send it');
    expect(saved[0].askPhotos).toBe(false);
    expect(r.data.form.buttonText).toBe('Send it');
  });

  it('refuses a required comment while comments are off (checked against what is saved)', async () => {
    const { svc } = setup({ form: { askComment: false } });
    expect(await msg(svc.saveSettings(S, OWNER, { commentRequired: true }))).toContain('comment');
  });

  it('makes a signed link for an order of this store only', async () => {
    const ok = setup({ order: { sellerOrders: [{ storeId: S }] } });
    const r: any = await ok.svc.orderLink(S, OWNER, O1);
    expect(r.data.url.startsWith('https://amara.solvexo.store/review?o=')).toBe(true);
    const other = setup({ order: { sellerOrders: [{ storeId: 'b'.repeat(24) }] } });
    expect(await msg(other.svc.orderLink(S, OWNER, O1))).toContain('Order not found');
    expect(await msg(ok.svc.orderLink(S, OWNER, 'nope'))).toContain('Order not found');
  });
});

describe('StoreReviewsService.publicForm', () => {
  it('lists the store\'s products and hides the switch itself', async () => {
    const { svc } = setup();
    const r: any = await svc.publicForm(S);
    expect(r.data.enabled).toBe(true);
    expect(r.data.products.length).toBe(2);
    expect(r.data.form.enabled).toBe(undefined);
    expect(r.data.order).toBe(null);
  });
  it('says nothing more than "closed" when the link is off', async () => {
    const { svc } = setup({ form: { enabled: false } });
    const r: any = await svc.publicForm(S);
    expect(r.data.enabled).toBe(false);
    expect(r.data.products).toBe(undefined);
  });
  it('gives no product list when the seller turned it off', async () => {
    const { svc } = setup({ form: { askProduct: false } });
    const r: any = await svc.publicForm(S);
    expect(r.data.products.length).toBe(0);
  });
});

describe('StoreReviewsService.uploadPhoto', () => {
  it('refuses anything that is not a photo', async () => {
    const { svc } = setup();
    (svc as any).uploadService = { uploadFile: async () => ({ url: 'x' }) };
    expect(await msg(svc.uploadPhoto(S, { buffer: Buffer.from('x'), originalname: 'a.exe', mimetype: 'application/octet-stream', size: 1 }))).toContain('photo');
    expect(await msg(svc.uploadPhoto(S, { buffer: Buffer.from('x'), originalname: 'a.svg', mimetype: 'image/svg+xml', size: 1 }))).toContain('photo');
    expect(await msg(svc.uploadPhoto(S, { buffer: Buffer.alloc(6 * 1024 * 1024), originalname: 'a.jpg', mimetype: 'image/jpeg', size: 6 * 1024 * 1024 }))).toContain('5 MB');
  });
  it('keeps this store\'s photos in its own folder', () => {
    expect(reviewUploadFolder(S)).toBe(`uploads/review-link/${S}`);
  });
});
