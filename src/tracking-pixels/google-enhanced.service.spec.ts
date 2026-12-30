/* eslint-disable prettier/prettier */
import { buildGoogleUserData, GoogleEnhancedService } from './google-enhanced.service';

const STORE = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const ORDER = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const q = (v: unknown): any => { const o: any = { select: () => o, lean: () => o, then: (res: any, rej: any) => Promise.resolve(v).then(res, rej) }; return o; };

describe('buildGoogleUserData', () => {
  const buyer = { email: ' Ali@Example.com ', isGuest: false };
  const addr = { recipientName: 'Ali Raza Khan', phoneNumber: '0300 1234567', addressLine1: '12 Main Rd', city: 'Lahore', state: 'Punjab', zipCode: '54000', country: 'PK' };

  it('gives email, an E.164 phone and a full address (first and last name, postal code, 2-letter country)', () => {
    const d = buildGoogleUserData(buyer, addr, 'PK');
    expect(d.email).toBe('ali@example.com');
    expect(d.phone_number).toBe('+923001234567');
    expect(d.address).toEqual({ first_name: 'Ali', last_name: 'Khan', postal_code: '54000', country: 'PK', street: '12 Main Rd', city: 'Lahore', region: 'Punjab' });
  });

  it('never turns a country NAME into a wrong 2-letter code: it uses the store country instead, or sends no address', () => {
    expect(buildGoogleUserData(buyer, { ...addr, country: 'Pakistan' }, 'PK').address?.country).toBe('PK');
    expect(buildGoogleUserData(buyer, { ...addr, country: 'Pakistan' }, null).address?.country).toBe('PK');
    expect(buildGoogleUserData(buyer, { ...addr, country: 'Atlantis' }, null).address).toBe(undefined);
  });

  it('a guest uses the real contact email, not the made-up login one', () => {
    expect(buildGoogleUserData({ isGuest: true, email: 'guest-123@guest.invalid', contactEmail: 'real@shop.test' }, null, 'PK').email).toBe('real@shop.test');
  });

  it('skips what it cannot place instead of guessing', () => {
    const d = buildGoogleUserData({ email: 'bad' }, { recipientName: 'Madonna', phoneNumber: '03001234567', zipCode: '', country: '' }, null);
    expect(d).toEqual({});
  });
});

function setup(over: { settings?: any; orders?: any[]; user?: any } = {}) {
  const order = { _id: ORDER, userId: 'u1', orderNumber: '1', currency: 'PKR', createdAt: new Date(), isDelete: false, shippingAddress: { recipientName: 'Ali Raza', phoneNumber: '0300 1234567', zipCode: '54000', country: 'PK' }, sellerOrders: [{ storeId: STORE, items: [], shippingFee: 0 }], totalAmount: 10, subtotal: 10 };
  const repos: any = {
    trackingPixelSettingsModel: { findOne: () => q(over.settings === undefined ? { googleAdsId: 'AW-1234567', googleAdsConversionLabel: 'abcd1234', googleEnhancedConversions: true } : over.settings) },
    storeModel: { findOne: () => q({ _id: STORE, slug: 'shop', country: 'PK' }) },
    orderModel: { find: () => q(over.orders ?? [order]) },
    userModel: { findById: () => q(over.user ?? { email: 'ali@example.com', isGuest: false, name: 'Ali Raza' }) },
  };
  return new GoogleEnhancedService({ repositories: repos } as any);
}
const user = { userId: 'u1', storeId: STORE };

describe('GoogleEnhancedService.userData', () => {
  it("returns the buyer's own details for their own fresh order when the seller switched it on", async () => {
    const r = await setup().userData(user, STORE, [ORDER]);
    expect(r.data?.email).toBe('ali@example.com');
    expect(r.data?.phone_number).toBe('+923001234567');
  });

  it('returns nothing when the seller has not switched it on, or the Ads id / label is missing', async () => {
    expect((await setup({ settings: { googleAdsId: 'AW-1', googleAdsConversionLabel: 'x', googleEnhancedConversions: false } }).userData(user, STORE, [ORDER])).data).toBe(null);
    expect((await setup({ settings: { googleAdsId: 'AW-1', googleAdsConversionLabel: null, googleEnhancedConversions: true } }).userData(user, STORE, [ORDER])).data).toBe(null);
    expect((await setup({ settings: null }).userData(user, STORE, [ORDER])).data).toBe(null);
  });

  it("someone else's order, a wrong id or an old order give nothing", async () => {
    expect((await setup({ orders: [] }).userData({ userId: 'other', storeId: STORE }, STORE, [ORDER])).data).toBe(null);
    expect((await setup().userData(user, STORE, ['nope'])).data).toBe(null);
    expect((await setup().userData(user, STORE, [])).data).toBe(null);
    const old = [{ _id: ORDER, userId: 'u1', createdAt: new Date(Date.now() - 3 * 3600_000), sellerOrders: [{ storeId: STORE, items: [] }] }];
    expect((await setup({ orders: old }).userData(user, STORE, [ORDER])).data).toBe(null);
  });
});
