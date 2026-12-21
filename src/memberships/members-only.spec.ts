/* eslint-disable prettier/prettier */
import { MembersGateService } from './members-gate.service';
import { StorePagesService, lockedPage } from '../store-pages/store-pages.service';
import { CartService } from '../cart/cart.service';
import { ProductsService } from '../products/products.service';

const S = 's1';
const PLAN = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const chain = (v: any) => ({ select: () => chain(v), lean: async () => v, then: (r: any) => Promise.resolve(v).then(r) });

function gate(over: { members?: string[]; plans?: any[]; entitlementError?: Error; stores?: any[] } = {}) {
  const members = over.members ?? [];
  const plans = over.plans ?? [{ _id: PLAN, storeId: S, name: 'Gold', status: 'active', productId: null }];
  const planModel: any = {
    findOne: (q: any) => chain(plans.find((p) => String(p._id) === String(q._id) && p.storeId === q.storeId && (!q.status || p.status === q.status)) ?? null),
    exists: async (q: any) => (plans.some((p) => p.storeId === q.storeId && p.productId === q.productId) ? { _id: 'x' } : null),
  };
  const memberships: any = { hasPlanAccess: async (_s: string, customer: string, plan: string) => members.includes(customer) && plan === PLAN };
  const entitlements: any = { assertFeatureAllowed: async () => { if (over.entitlementError) throw over.entitlementError; } };
  const db: any = { repositories: { storeModel: { findOne: (q: any) => chain((over.stores ?? [{ _id: S, sellerId: 'seller-1' }]).find((x) => x._id === q._id && x.sellerId === q.sellerId) ?? null) } } };
  return new MembersGateService(db, memberships, entitlements, planModel);
}

describe('MembersGateService.canView', () => {
  it('lets in members, the store owner, its staff and admins; keeps everyone else out', async () => {
    const g = gate({ members: ['buyer-1'] });
    expect(await g.canView(S, PLAN, null)).toBe(false);
    expect(await g.canView(S, PLAN, undefined)).toBe(false);
    expect(await g.canView(S, PLAN, { userId: 'buyer-1', role: 'user' })).toBe(true);
    expect(await g.canView(S, PLAN, { userId: 'buyer-2', role: 'user' })).toBe(false);
    expect(await g.canView(S, PLAN, { userId: 'seller-1', role: 'seller' })).toBe(true);
    expect(await g.canView(S, PLAN, { userId: 'seller-9', role: 'seller' })).toBe(false);
    expect(await g.canView(S, PLAN, { userId: 'st1', role: 'staff', storeId: S })).toBe(true);
    expect(await g.canView(S, PLAN, { userId: 'st1', role: 'staff', storeId: 'other' })).toBe(false);
    expect(await g.canView(S, PLAN, { userId: 'a1', role: 'admin' })).toBe(true);
    expect(await g.canView(S, PLAN, { userId: 'x', role: 'pos' })).toBe(false);
  });
});

describe('MembersGateService.assertCanLockWith', () => {
  it('accepts an active plan of the store', async () => {
    expect(await gate().assertCanLockWith(S, PLAN)).toEqual({ id: PLAN, name: 'Gold' });
  });

  it('refuses an unknown, archived or foreign plan and a malformed id', async () => {
    const g = gate({ plans: [{ _id: PLAN, storeId: S, name: 'Gold', status: 'archived' }, { _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', storeId: 'other', name: 'X', status: 'active' }] });
    for (const id of [PLAN, 'bbbbbbbbbbbbbbbbbbbbbbbb', 'cccccccccccccccccccccccc', 'not-an-id']) {
      let err: any; try { await g.assertCanLockWith(S, id); } catch (e) { err = e; }
      expect(String(err?.message)).toContain('active membership plans');
    }
  });

  it('refuses the product that sells a plan (nobody could ever become a member) but accepts any other product', async () => {
    const g = gate({ plans: [{ _id: PLAN, storeId: S, name: 'Gold', status: 'active', productId: 'prod-plan' }] });
    let err: any; try { await g.assertCanLockWith(S, PLAN, { productId: 'prod-plan' }); } catch (e) { err = e; }
    expect(String(err?.message)).toContain('become a member');
    expect((await g.assertCanLockWith(S, PLAN, { productId: 'prod-other' })).id).toBe(PLAN);
  });

  it('stops when the store\'s Solvexo plan has no memberships', async () => {
    const g = gate({ entitlementError: new Error('Your plan does not include this') });
    let err: any; try { await g.assertCanLockWith(S, PLAN); } catch (e) { err = e; }
    expect(String(err?.message)).toContain('does not include');
  });
});

describe('MembersGateService.assertCanBuy', () => {
  it('lets a member buy and tells a non-member which plan to join', async () => {
    const g = gate({ members: ['buyer-1'] });
    await g.assertCanBuy(S, PLAN, 'buyer-1', 'Course');
    let err: any; try { await g.assertCanBuy(S, PLAN, 'buyer-2', 'Course'); } catch (e) { err = e; }
    expect(String(err?.message)).toBe('"Course" is for members only. Join "Gold" to buy it.');
    let err2: any; try { await g.assertCanBuy(S, PLAN, '', 'Course'); } catch (e) { err2 = e; }
    expect(err2).toBeTruthy();
  });
});

describe('members-only pages', () => {
  const page = { _id: 'p1', storeId: S, type: 'custom', slug: 'vip', title: 'VIP lounge', status: 'published', requiresPlan: PLAN, sections: [{ type: 'rich_text', settings: { secret: 'TOP SECRET CONTENT' } }], draft: { sections: [{ secret: 'DRAFT SECRET' }] }, translations: { ur: { title: 'SECRET UR' } } };
  const make = (members: string[] = [], pageRow: any = page) => {
    const pageModel: any = { findOne: () => ({ then: (r: any) => Promise.resolve(pageRow).then(r), lean: async () => pageRow }) };
    const db: any = { repositories: { storePageModel: pageModel, storeModel: {} } };
    const svc: any = new (StorePagesService as any)(db, {}, {}, {}, gate({ members }));
    svc.resolveInstalledThemeId = async () => undefined;
    svc.presentPageForTheme = async (p: any) => ({ ...(p.toObject ? p.toObject() : p) });
    return svc as StorePagesService;
  };

  it('a visitor or a non-member gets a notice and NONE of the content (also not draft or translations)', async () => {
    for (const viewer of [null, { userId: 'buyer-2', role: 'user' }]) {
      const res: any = await make(['buyer-1']).getPublicPage(S, 'vip', undefined, viewer as any);
      const text = JSON.stringify(res);
      expect(res.data.locked).toBe(true);
      expect(res.data.lockedPlan).toEqual({ id: PLAN, name: 'Gold' });
      expect(res.data.seo.noindex).toBe(true);
      expect(text.includes('TOP SECRET')).toBe(false);
      expect(text.includes('DRAFT SECRET')).toBe(false);
      expect(text.includes('SECRET UR')).toBe(false);
      expect(text).toContain('Gold');
    }
  });

  it('a member and the store owner get the real page', async () => {
    const svc = make(['buyer-1']);
    for (const viewer of [{ userId: 'buyer-1', role: 'user' }, { userId: 'seller-1', role: 'seller' }]) {
      const res: any = await svc.getPublicPage(S, 'vip', undefined, viewer);
      expect(res.data.locked).toBe(undefined);
      expect(JSON.stringify(res).includes('TOP SECRET CONTENT')).toBe(true);
    }
  });

  it('a public page is untouched by the gate', async () => {
    const res: any = await make([], { ...page, requiresPlan: null }).getPublicPage(S, 'vip', undefined, null);
    expect(res.data.locked).toBe(undefined);
    expect(JSON.stringify(res).includes('TOP SECRET CONTENT')).toBe(true);
  });

  it('lockedPage keeps only what a notice needs', () => {
    const out: any = lockedPage(page, null);
    expect(Object.keys(out).sort()).toEqual(['_id', 'locked', 'lockedPlan', 'sections', 'seo', 'slug', 'status', 'storeId', 'title', 'type']);
    expect(JSON.stringify(out)).toContain('this membership');
    const block = out.sections[0].blocks[0];
    expect(block.type).toBe('paragraph'); // a block type the rich-text section really accepts
    expect(block.settings.text).toContain('href="/memberships"');
    expect(block.settings.text).toContain('href="/login"');
  });

  it('the notice HTML is valid for the real section validator and a plan name cannot inject markup', async () => {
    const { validateSectionSettings, validateBlocksOfType, SECTION_ALLOWED_BLOCK_TYPES } = require('../common/store-content/section-settings.validator');
    const evil: any = lockedPage(page, { id: PLAN, name: '<img src=x onerror=alert(1)> & "Gold"' });
    expect(evil.sections[0].blocks[0].settings.text.includes('<img')).toBe(false);
    expect(evil.sections[0].blocks[0].settings.text).toContain('&#60;img');
    const ok: any = lockedPage(page, { id: PLAN, name: 'Gold & Silver "VIP"' });
    let err: any;
    try { validateSectionSettings('rich_text', ok.sections[0].settings); validateBlocksOfType(ok.sections[0].blocks, SECTION_ALLOWED_BLOCK_TYPES.rich_text); } catch (e) { err = e; }
    expect(err).toBe(undefined);
  });

  it('the page list says "members only" without giving the plan id', async () => {
    const rows = [{ slug: 'a', title: 'A', requiresPlan: PLAN }, { slug: 'b', title: 'B', requiresPlan: null }];
    const db: any = { repositories: { storePageModel: { find: () => ({ select: () => ({ lean: async () => rows }) }) } } };
    const svc: any = new (StorePagesService as any)(db, {}, {}, {}, gate());
    const res: any = await svc.listPublicPages(S);
    expect(res.data.map((p: any) => p.membersOnly)).toEqual([true, false]);
    expect(JSON.stringify(res).includes(PLAN)).toBe(false);
  });

  describe('setting it', () => {
    const owned = (row: any) => {
      const updates: any[] = [];
      const pageModel: any = {
        findOne: () => ({ then: (r: any) => Promise.resolve(row).then(r), lean: async () => row }),
        findOneAndUpdate: async (_f: any, u: any) => { updates.push(u.$set); return { ...row, ...u.$set }; },
      };
      const db: any = { repositories: { storePageModel: pageModel, storeModel: { findById: async () => ({ _id: S, sellerId: 'seller-1', isDelete: false }) } } };
      const svc: any = new (StorePagesService as any)(db, {}, {}, {}, gate());
      svc.findOwnedPage = async () => row;
      return { svc: svc as StorePagesService, updates };
    };
    const fails = async (p: Promise<any>) => { try { await p; return ''; } catch (e: any) { return String(e?.message); } };

    it('saves a valid plan and clears it with null', async () => {
      const { svc, updates } = owned({ ...page, requiresPlan: null });
      await svc.updatePage(S, 'seller-1', 'p1', { requiresPlan: PLAN } as any);
      await svc.updatePage(S, 'seller-1', 'p1', { requiresPlan: null } as any);
      expect(updates.map((u) => u.requiresPlan)).toEqual([PLAN, null]);
    });

    it('refuses the home page, a policy page and an unknown plan', async () => {
      expect(await fails(owned({ ...page, type: 'home', requiresPlan: null }).svc.updatePage(S, 'seller-1', 'p1', { requiresPlan: PLAN } as any))).toContain('home page');
      expect(await fails(owned({ ...page, policyType: 'privacy_policy', requiresPlan: null }).svc.updatePage(S, 'seller-1', 'p1', { requiresPlan: PLAN } as any))).toContain('policy page');
      expect(await fails(owned({ ...page, requiresPlan: null }).svc.updatePage(S, 'seller-1', 'p1', { requiresPlan: 'cccccccccccccccccccccccc' } as any))).toContain('active membership plans');
    });

    it('a members-only page cannot be turned into a policy page', async () => {
      expect(await fails(owned({ ...page }).svc.updatePage(S, 'seller-1', 'p1', { policyType: 'privacy_policy' } as any))).toContain('make it public first');
    });
  });
});

describe('members-only products', () => {
  const PRODUCT = { _id: 'prod-1', storeId: S, status: 'active', isDelete: false, name: 'VIP Tee', images: [], requiresPlan: PLAN };
  const VARIANT = { _id: 'var-1', productId: 'prod-1', status: 'active', isDelete: false, price: 10, currency: 'USD', images: [], options: [] };
  const cart = (members: string[], product: any = PRODUCT) => {
    const created: any[] = [];
    const byId = (row: any) => ({ findOne: () => { const c: any = { lean: async () => row, select: () => c }; return c; } });
    const db: any = { repositories: { cartModel: { findOne: async () => null, create: async (d: any) => { created.push(d); return d; } }, productModel: byId(product), productVariantModel: byId(VARIANT), wishListModel: {} } };
    return { svc: new CartService(db, undefined, gate({ members })), created };
  };
  const dto: any = { storeId: S, productId: 'prod-1', productVariantId: 'var-1', quantity: 1 };

  it('a non-member cannot put it in the cart and is told which plan to join', async () => {
    const { svc, created } = cart(['buyer-1']);
    let err: any; try { await svc.addToCart('buyer-2', S, dto); } catch (e) { err = e; }
    expect(String(err?.message)).toBe('"VIP Tee" is for members only. Join "Gold" to buy it.');
    expect(created.length).toBe(0);
  });

  it('a member can, and a public product is unaffected', async () => {
    const a = cart(['buyer-1']);
    await a.svc.addToCart('buyer-1', S, dto);
    expect(a.created.length).toBe(1);
    const b = cart([], { ...PRODUCT, requiresPlan: null });
    await b.svc.addToCart('anyone', S, dto);
    expect(b.created.length).toBe(1);
  });

  it('ProductsService accepts null / empty as public, refuses a non-string, and validates a plan through the gate', async () => {
    const svc: any = new (ProductsService as any)(undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, gate());
    expect(await svc.resolveRequiresPlan(S, null)).toBe(null);
    expect(await svc.resolveRequiresPlan(S, '')).toBe(null);
    expect(await svc.resolveRequiresPlan(S, PLAN, 'prod-x')).toBe(PLAN);
    let err: any; try { await svc.resolveRequiresPlan(S, 42); } catch (e) { err = e; }
    expect(String(err?.message)).toContain('plan id or null');
    let err2: any; try { await svc.resolveRequiresPlan(S, 'cccccccccccccccccccccccc'); } catch (e) { err2 = e; }
    expect(String(err2?.message)).toContain('active membership plans');
  });
});
