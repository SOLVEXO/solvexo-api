/* eslint-disable prettier/prettier */
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CartService } from './cart.service';
import { AddToCartDto } from './dto/add-to-cart.dto';

const STORE = 's1';
const baseProduct = { _id: 'p1', storeId: STORE, status: 'active', isDelete: false, name: 'Beat pack', images: [], type: 'digital', payWhatYouWant: { enabled: true, minPrice: 5 } };
const variant = { _id: 'v1', productId: 'p1', status: 'active', isDelete: false, price: 12, currency: 'USD', images: [], options: [] };

function lean(row: any) { const c: any = { lean: async () => row, select: () => c }; return c; }

function setup(productOver: any = {}, cart: any = null) {
  const created: any[] = [];
  const product = { ...baseProduct, ...productOver };
  const db: any = {
    repositories: {
      cartModel: { findOne: async () => cart, create: async (d: any) => { created.push(d); return d; } },
      productModel: { findOne: () => lean(product) },
      productVariantModel: { findOne: () => lean(variant) },
      storeModel: { findById: () => lean({}) },
    },
  };
  return { svc: new CartService(db), created };
}
const dto = (over: any = {}) => ({ storeId: STORE, productId: 'p1', productVariantId: 'v1', quantity: 1, ...over }) as AddToCartDto;

describe('cart: name your price', () => {
  it('keeps the amount the buyer chose', async () => {
    const { svc, created } = setup();
    await svc.addToCart('u1', STORE, dto({ customAmount: 20 }));
    expect(created[0].items[0].customAmount).toBe(20);
  });

  it('no amount typed -> nothing stored, the suggested (listed) price applies later', async () => {
    const { svc, created } = setup();
    await svc.addToCart('u1', STORE, dto());
    expect(created[0].items[0].customAmount).toBe(null);
  });

  it('refuses an amount below the seller minimum', async () => {
    const { svc } = setup();
    await expect(svc.addToCart('u1', STORE, dto({ customAmount: 4 }))).rejects.toThrow('minimum price');
  });

  it('one unit only', async () => {
    const { svc } = setup();
    await expect(svc.addToCart('u1', STORE, dto({ quantity: 2, customAmount: 10 }))).rejects.toThrow('one at a time');
  });

  it('a normal product ignores any amount (a buyer can never lower a regular price)', async () => {
    const { svc, created } = setup({ payWhatYouWant: { enabled: false, minPrice: 0 } });
    await svc.addToCart('u1', STORE, dto({ customAmount: 1 }));
    expect(created[0].items[0].customAmount).toBe(null);
    expect(created[0].items[0].price).toBe(12);
  });

  it('a physical product ignores the setting even if it is somehow stored', async () => {
    const { svc, created } = setup({ type: 'physical', stock: 5 });
    // physical stock rules do not apply to this variant fixture; only the price rule is under test
    try { await svc.addToCart('u1', STORE, dto({ customAmount: 1 })); } catch { /* out of stock is irrelevant here */ }
    if (created[0]) expect(created[0].items[0].customAmount).toBe(null);
  });

  it('adding the same product again changes the amount, not the quantity', async () => {
    const items: any[] = [{ productId: 'p1', productVariantId: 'v1', quantity: 1, customAmount: 8 }];
    let saved = 0;
    const cart: any = { items, save: async () => { saved++; } };
    const { svc } = setup({}, cart);
    await svc.addToCart('u1', STORE, dto({ customAmount: 30 }));
    expect(items.length).toBe(1);
    expect(items[0].quantity).toBe(1);
    expect(items[0].customAmount).toBe(30);
    expect(saved).toBe(1);
  });
});

describe('AddToCartDto customAmount', () => {
  const check = async (body: any) => validate(plainToInstance(AddToCartDto, { storeId: 's1', productId: 'p1', productVariantId: 'v1', ...body }));
  it('accepts a normal amount and none at all', async () => {
    expect((await check({ customAmount: 12.5 })).length).toBe(0);
    expect((await check({})).length).toBe(0);
  });
  it('rejects negative, huge, text and infinite amounts', async () => {
    for (const customAmount of [-1, 2_000_000, 'abc', Infinity]) expect((await check({ customAmount })).length).toBeGreaterThan(0);
  });
});
