/* eslint-disable prettier/prettier */
import { ConflictException } from '@nestjs/common';
import { StoreReviewsService } from './store-reviews.service';
import { signReviewOrderToken } from './review-link-token.util';
import { reviewUploadFolder } from './review-link-submit.util';
import { validateReviewFields } from './review-fields.util';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-review-links';

const S = 'a'.repeat(24);
const OWNER = 'seller1';
const P1 = '1'.repeat(24);
const P2 = '2'.repeat(24);
const O1 = '9'.repeat(24);
const SV1 = '3'.repeat(24);
const SERVICES = [{ _id: SV1, name: 'Haircut', images: [] }];

const chain = (value: any) => { const c: any = { select: () => c, sort: () => c, limit: () => c, lean: async () => value }; return c; };
const msg = async (p: Promise<unknown>): Promise<string> => { try { await p; return ''; } catch (e: any) { return String(e?.message ?? e); } };

/** Plain fakes (no jest API). */
function setup(opts: { form?: any; order?: any; products?: any[]; recentLinkReviews?: number; createError?: any; page?: any; pages?: any[]; templates?: any[]; ratings?: any[]; agg?: any[]; users?: any[]; storePages?: any } = {}) {
  const created: any[] = [];
  const seen: { filter?: any } = {};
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
    bookableServiceModel: {
      find: () => chain(SERVICES),
      findOne: (q: any) => chain(SERVICES.find((s) => s._id === String(q._id)) ?? null),
    },
    collectionTemplateModel: { find: () => chain(opts.templates ?? []), findOne: () => chain(null) },
    storePageModel: { findOne: () => chain(opts.page ?? null), find: () => chain(opts.pages ?? []), updateOne: async () => ({}) },
    userModel: { findById: () => chain({ name: 'Bilal' }), find: () => chain(opts.users ?? []) },
    ratingModel: {
      countDocuments: async () => opts.recentLinkReviews ?? 0,
      find: (flt: any) => { seen.filter = flt; return chain(opts.ratings ?? []); },
      aggregate: async () => opts.agg ?? [],
      create: async (d: any) => { if (opts.createError) throw opts.createError; created.push(d); return { _id: 'R1', ...d }; },
    },
  };
  const settingsModel: any = {
    findOne: () => chain(opts.form ?? null),
    findOneAndUpdate: async (f: any, u: any) => { saved.push(u.$set); return {}; },
  };
  const notifications: any = { notify: async (n: any) => { notified.push(n); } };
  const svc = new StoreReviewsService({ repositories: repos } as any, settingsModel, notifications, undefined, opts.storePages);
  return { svc, created, notified, saved, seen };
}

const base = { name: 'Ayesha', contact: 'ayesha@x.com', rating: 5, comment: 'Great shop' };

describe('seller-built review form', () => {
  const SEC = '7'.repeat(24);
  const fields = [
    { id: 'rv_rating', type: 'rating', label: 'Stars' },
    { id: 'rv_name', type: 'name', label: 'Aap ka naam', required: false },
    { id: 'q_city', type: 'dropdown', label: 'City', required: true, options: ['Lahore', 'Karachi'] },
  ];
  const page = { sections: [{ _id: SEC, type: 'review_form', enabled: true, settings: { fields } }] };

  it('checks the answers against the saved fields and needs no contact when the seller removed it', async () => {
    const { svc, created } = setup({ page });
    await svc.submit(S, { rating: 4, sectionId: SEC, answers: [{ questionId: 'q_city', value: 'Lahore' }] } as any);
    expect(created[0].reviewerName).toBe('Customer');
    expect(created[0].contactKey).toBe(null);
    expect(created[0].extraAnswers[0].question).toBe('City');
    expect(created[0].extraAnswers[0].answer).toBe('Lahore');
  });

  it('refuses a missing required question and a choice that is not offered', async () => {
    const { svc, created } = setup({ page });
    expect(await msg(svc.submit(S, { rating: 4, sectionId: SEC } as any))).toBe('City is required');
    expect(await msg(svc.submit(S, { rating: 4, sectionId: SEC, answers: [{ questionId: 'q_city', value: 'Multan' }] } as any))).toBe('"Multan" is not a choice of City');
    expect(created.length).toBe(0);
  });

  it('without that section the usual rules apply', async () => {
    const { svc } = setup();
    expect(await msg(svc.submit(S, { rating: 4, sectionId: SEC } as any))).toBe('Please write your name');
  });
});

describe('validateReviewFields', () => {
  const stars = { id: 'rv_rating', type: 'rating', label: 'Stars' };
  it('keeps the stars and refuses field kinds a review form does not have', () => {
    expect(() => validateReviewFields([stars])).not.toThrow();
    expect(() => validateReviewFields([])).toThrow();
    expect(() => validateReviewFields([stars, { id: 'q_file', type: 'file', label: 'CV' }])).toThrow();
  });
});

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

  it('a service is offered in the form and its review is kind "service"', async () => {
    const { svc, created } = setup();
    const form: any = await svc.publicForm(S);
    expect(form.data.products.map((p: any) => p.id)).toContain(`svc_${SV1}`);
    await svc.submit(S, { ...base, productId: `svc_${SV1}` } as any);
    expect(created[0].kind).toBe('service');
    expect(created[0].serviceId).toBe(SV1);
    expect(created[0].productId).toBe(null);
    expect(created[0].contactKey).toBe(`e:ayesha@x.com:svc:${SV1}`);
  });

  it('refuses a service this store does not offer', async () => {
    const { svc, created } = setup();
    expect(await msg(svc.submit(S, { ...base, productId: `svc_${'4'.repeat(24)}` } as any))).toBe('Choose a service from the list');
    expect(created.length).toBe(0);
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
    expect(r.data.products.length).toBe(3);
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

describe('StoreReviewsService.ensureReviewPage', () => {
  const fakePages = (over: any = {}) => {
    const calls: any = { create: [], sections: [], publish: [] };
    return {
      calls,
      svc: {
        createPage: async (...a: any[]) => { calls.create.push(a); if (over.conflict) throw new ConflictException('exists'); return { data: { _id: 'PG1' } }; },
        updateSections: async (...a: any[]) => { calls.sections.push(a); },
        publish: async (...a: any[]) => { calls.publish.push(a); if (over.publishFails) throw new Error('boom'); },
      },
    };
  };

  it('makes the review page once: a published page with a Review form section', async () => {
    const p = fakePages();
    const { svc } = setup({ storePages: p.svc });
    const r: any = await svc.ensureReviewPage(S, OWNER);
    expect(r.created).toBe(true);
    expect(r.data.url).toBe('https://amara.solvexo.store/review');
    expect(p.calls.create[0][2].slug).toBe('review');
    expect(p.calls.sections[0][3].sections[0].type).toBe('review_form');
    expect(p.calls.publish.length).toBe(1);
  });

  it('leaves an existing page with that address alone', async () => {
    const p = fakePages();
    const { svc } = setup({ storePages: p.svc, page: { _id: 'OLD', status: 'published' } });
    const r: any = await svc.ensureReviewPage(S, OWNER);
    expect(r.created).toBe(false);
    expect(r.data.pageId).toBe('OLD');
    expect(p.calls.create.length).toBe(0);
  });

  it('two clicks at once: the loser finds the page the winner made', async () => {
    const p = fakePages({ conflict: true });
    let calls = 0;
    const { svc } = setup({ storePages: p.svc });
    (svc as any).r.storePageModel.findOne = () => chain(calls++ === 0 ? null : { _id: 'WIN', status: 'published' });
    const r: any = await svc.ensureReviewPage(S, OWNER);
    expect(r.created).toBe(false);
    expect(r.data.pageId).toBe('WIN');
  });

  it('removes the half-made page when publishing fails', async () => {
    const p = fakePages({ publishFails: true });
    const { svc } = setup({ storePages: p.svc });
    const updates: any[] = [];
    (svc as any).r.storePageModel.updateOne = async (...a: any[]) => { updates.push(a); return {}; };
    expect(await msg(svc.ensureReviewPage(S, OWNER))).toContain('boom');
    expect(updates.some((u) => u[1]?.$set?.isDelete === true)).toBe(true);
  });
});

describe('StoreReviewsService.siteCheck', () => {
  const sec = (type: string) => [{ type, enabled: true }];
  it('live when a published page holds the section', async () => {
    const { svc } = setup({ pages: [{ type: 'home', sections: sec('customer_reviews') }] });
    const r: any = await svc.siteCheck(S, OWNER);
    expect(r.data.status).toBe('live');
    expect(r.data.pages[0].title).toBe('Home page');
  });
  it('live when a published product template holds the section', async () => {
    const { svc } = setup({ templates: [{ resourceType: 'product', status: 'published', sections: sec('customer_reviews') }] });
    const r: any = await svc.siteCheck(S, OWNER);
    expect(r.data.status).toBe('live');
    expect(r.data.pages[0].title).toBe('Product page');
  });
  it('a collection template with it only in the draft is draft_only', async () => {
    const { svc } = setup({ templates: [{ resourceType: 'collection', status: 'published', sections: [], draft: { sections: sec('customer_reviews') } }] });
    expect((await svc.siteCheck(S, OWNER) as any).data.status).toBe('draft_only');
  });
  it('draft only when it was added but not published', async () => {
    const { svc } = setup({ pages: [{ type: 'custom', title: 'About', status: 'published', sections: [], draft: { sections: sec('customer_reviews') } }] });
    expect((await svc.siteCheck(S, OWNER) as any).data.status).toBe('draft_only');
  });
  it('a section on a page that is not published does not count as live', async () => {
    const { svc } = setup({ pages: [{ type: 'custom', title: 'Hidden', status: 'draft', sections: sec('customer_reviews') }] });
    expect((await svc.siteCheck(S, OWNER) as any).data.status).toBe('draft_only');
  });
  it('missing when no page has it', async () => {
    const { svc } = setup({ pages: [{ type: 'home', sections: sec('hero') }] });
    expect((await svc.siteCheck(S, OWNER) as any).data.status).toBe('missing');
  });
  it('a section switched off does not count', async () => {
    const { svc } = setup({ pages: [{ type: 'home', sections: [{ type: 'customer_reviews', enabled: false }] }] });
    expect((await svc.siteCheck(S, OWNER) as any).data.status).toBe('missing');
  });
});

describe('StoreReviewsService.publicList', () => {
  const rows = [
    { _id: 'R1', userId: null, productId: null, reviewerName: 'Ayesha', reviewerContact: 'ayesha@x.com', rating: 5, comments: [{ text: 'Lovely' }], media: [], isVerifiedPurchase: false, isAnonymous: false, createdAt: new Date('2026-12-01'), sellerReply: { text: 'Thanks!' } },
    { _id: 'R2', userId: 'U1', productId: P1, rating: 4, comments: [], media: ['a.jpg'], isVerifiedPurchase: true, isAnonymous: false, createdAt: new Date('2026-11-01') },
    { _id: 'R3', userId: 'U2', productId: null, rating: 3, comments: [{ text: 'ok' }], media: [], isAnonymous: true, createdAt: new Date('2026-10-01') },
  ];
  const ctx = () => setup({ ratings: rows, agg: [{ sum: 12, count: 3 }], users: [{ _id: 'U1', name: 'Bilal' }, { _id: 'U2', name: 'Zed' }] });

  it('shows only what is safe: no contact, names by source, anonymous stays anonymous', async () => {
    const { svc } = ctx();
    const r: any = await svc.publicList(S, {});
    const json = JSON.stringify(r);
    expect(json.includes('ayesha@x.com')).toBe(false);
    expect(r.data.reviews[0]).toEqual({ id: 'R1', name: 'Ayesha', rating: 5, comment: 'Lovely', media: [], verified: false, createdAt: rows[0].createdAt, productName: null, reply: 'Thanks!' });
    expect(r.data.reviews[1].name).toBe('Bilal');
    expect(r.data.reviews[1].productName).toBe('Tee');
    expect(r.data.reviews[2].name).toBe('');
    expect(r.data.stats).toEqual({ count: 3, average: 4 });
  });

  it('by default only the reviews the seller switched on, and only approved ones', async () => {
    const { svc, seen } = ctx();
    await svc.publicList(S, {});
    expect(seen.filter.showOnSite).toBe(true);
    expect(seen.filter.status).toBe('published');
    expect(seen.filter.isDelete).toBe(false);
  });

  it('mode=all drops the switch; kind, minimum stars and limit are applied and clamped', async () => {
    const { svc, seen } = ctx();
    await svc.publicList(S, { mode: 'all', kind: 'store', minRating: '4', limit: '500' });
    expect(seen.filter.showOnSite).toBe(undefined);
    expect(seen.filter.kind).toBe('store');
    expect(seen.filter.rating).toEqual({ $gte: 4 });
  });
});
