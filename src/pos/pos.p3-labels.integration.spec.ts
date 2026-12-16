/* eslint-disable prettier/prettier */
import 'reflect-metadata';
import * as jwt from 'jsonwebtoken';
import { PosService } from './pos.service';
import { PosAuthorizer } from './pos-authorizer.service';
import { PosStoreSettingsService } from './pos-store-settings.service';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';

/** P3 label templates (per store, synced): read by any till, written by managers / the owner, validated, audited — on the in-memory harness. */
jest.setTimeout(240_000);
let h: MongoHarness; let svc: PosStoreSettingsService; let r: any;
beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret';
  h = await startMongoHarness(); r = h.repos;
  const dbs: any = { repositories: r };
  const pos = new PosService(dbs, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
  svc = new PosStoreSettingsService(dbs, pos, new PosAuthorizer(dbs, pos));
});
afterAll(async () => { await h?.stop(); });

type Seed = Awaited<ReturnType<typeof seedStore>>;
const tok = (s: Seed, who: 'manager' | 'cashier') => jwt.sign({ employeeId: who === 'manager' ? s.managerId : s.cashierId, storeId: s.storeId, role: who, type: 'pos_employee' }, 'test-secret', { expiresIn: '1h' });
const device = (s: Seed) => ({ user: { userId: s.sellerId, role: 'seller', posDevice: { deviceId: 'd1', storeId: s.storeId } } });
const code = async (p: Promise<any>) => { try { await p; return null; } catch (e: any) { return e?.response?.code ?? e?.message ?? 'error'; } };
const T = (o: any = {}) => ({ name: 'Shelf 50x30', widthMm: 50, heightMm: 30, barcodeType: 'ean13', ...o });

describe('label templates', () => {
  it('a new store has none; a manager saves them; every till reads the same list back', async () => {
    const s = await seedStore(h);
    expect((await svc.getLabelTemplates(device(s), s.storeId)).data.templates).toEqual([]);
    const put = await svc.putLabelTemplates(device(s), s.storeId, { templates: [T(), T({ name: 'Tiny', widthMm: 38, heightMm: 25, barcodeType: 'code128', showSku: true })] }, { employee: tok(s, 'manager') });
    expect(put.data.templates).toHaveLength(2);
    const got = (await svc.getLabelTemplates(device(s), s.storeId)).data;
    expect(got.templates.map((x: any) => x.name)).toEqual(['Shelf 50x30', 'Tiny']);
    expect(got.templates[1]).toMatchObject({ widthMm: 38, heightMm: 25, barcodeType: 'code128', showSku: true, showPrice: true });
    expect(got.updatedAt).toBeTruthy();
  });
  it('exactly one default: the first marked one, or the first when none is marked', async () => {
    const s = await seedStore(h);
    const m = { employee: tok(s, 'manager') };
    let res = await svc.putLabelTemplates(device(s), s.storeId, { templates: [T(), T({ name: 'B' }), T({ name: 'C', isDefault: true }), T({ name: 'D', isDefault: true })] }, m);
    expect(res.data.templates.map((x: any) => x.isDefault)).toEqual([false, false, true, false]);
    res = await svc.putLabelTemplates(device(s), s.storeId, { templates: [T(), T({ name: 'B' })] }, m);
    expect(res.data.templates.map((x: any) => x.isDefault)).toEqual([true, false]);
  });
  it('refuses a cashier, a bad size, a missing name, an unknown barcode type and a huge list; nothing is written', async () => {
    const s = await seedStore(h);
    const bad = async (templates: any, who: 'manager' | 'cashier' = 'manager') => code(svc.putLabelTemplates(device(s), s.storeId, { templates }, { employee: tok(s, who) }));
    expect(await bad([T()], 'cashier')).not.toBeNull();
    expect(await bad([T({ widthMm: 5 })])).toBe('LABEL_TEMPLATE_INVALID');
    expect(await bad([T({ heightMm: 20.55 })])).toBe('LABEL_TEMPLATE_INVALID');
    expect(await bad([T({ widthMm: 120 })])).toBe('LABEL_TEMPLATE_INVALID');
    expect(await bad([T({ heightMm: 301 })])).toBe('LABEL_TEMPLATE_INVALID');
    expect(await bad([T({ name: '  ' })])).toBe('LABEL_TEMPLATE_INVALID');
    expect(await bad([T({ barcodeType: 'qr' })])).toBe('LABEL_TEMPLATE_INVALID');
    expect(await bad(Array.from({ length: 21 }, () => T()))).toBe('LABEL_TEMPLATE_INVALID');
    expect(await bad('nope')).toBe('LABEL_TEMPLATE_INVALID');
    expect((await svc.getLabelTemplates(device(s), s.storeId)).data.templates).toEqual([]);
  });
  it('is store-scoped (another seller cannot read it) and audited with before / after names', async () => {
    const s = await seedStore(h); const o = await seedStore(h);
    await svc.putLabelTemplates(device(s), s.storeId, { templates: [T()] }, { employee: tok(s, 'manager') });
    expect(await code(svc.getLabelTemplates(device(o), s.storeId))).not.toBeNull();
    expect((await svc.getLabelTemplates(device(o), o.storeId)).data.templates).toEqual([]);
    const a = await r.posAuditLogModel.find({ storeId: s.storeId, action: 'label_templates_updated' }).lean();
    expect(a).toHaveLength(1);
    expect(a[0].metadata).toEqual({ before: [], after: ['Shelf 50x30'] }); // no sizes were sent: nothing about sizes in the audit
  });
  it('template sizes take 0.1 mm precision (2 in x 1 in = 50.8 x 25.4) and a tall 4 x 6 in label', async () => {
    const s = await seedStore(h); const m = { employee: tok(s, 'manager') };
    const res = await svc.putLabelTemplates(device(s), s.storeId, { templates: [T({ name: '2x1', widthMm: 50.8, heightMm: 25.4 }), T({ name: '4x6', widthMm: 101.6, heightMm: 152.4 })] }, m);
    expect(res.data.templates.map((x: any) => [x.widthMm, x.heightMm])).toEqual([[50.8, 25.4], [101.6, 152.4]]);
  });
});

describe('saved custom label sizes', () => {
  const Z = (o: any = {}) => ({ name: 'Shop sticker 2x1', widthMm: 50.8, heightMm: 25.4, gapMm: 2, ...o });
  it('are saved with the templates, read back by every till, and left alone when an older till sends only templates', async () => {
    const s = await seedStore(h); const m = { employee: tok(s, 'manager') };
    expect((await svc.getLabelTemplates(device(s), s.storeId)).data.sizes).toEqual([]);
    const put = await svc.putLabelTemplates(device(s), s.storeId, { templates: [T()], sizes: [Z(), Z({ id: 'big', name: 'Parcel 4x6', widthMm: 101.6, heightMm: 152.4, gapMm: 3 })] }, m);
    expect(put.data.sizes).toHaveLength(2);
    expect((await svc.getLabelTemplates(device(s), s.storeId)).data.sizes.map((x: any) => [x.name, x.widthMm, x.heightMm, x.gapMm])).toEqual([['Shop sticker 2x1', 50.8, 25.4, 2], ['Parcel 4x6', 101.6, 152.4, 3]]);
    await svc.putLabelTemplates(device(s), s.storeId, { templates: [T({ name: 'only templates' })] }, m); // no `sizes` key
    expect((await svc.getLabelTemplates(device(s), s.storeId)).data.sizes).toHaveLength(2);
    await svc.putLabelTemplates(device(s), s.storeId, { templates: [T()], sizes: [] }, m); // an empty list deletes them all
    expect((await svc.getLabelTemplates(device(s), s.storeId)).data.sizes).toEqual([]);
  });
  it('refuse a bad width / height / gap, a missing name and a long list, with the code LABEL_SIZE_INVALID; nothing is written', async () => {
    const s = await seedStore(h); const m = { employee: tok(s, 'manager') };
    const bad = async (sizes: any) => code(svc.putLabelTemplates(device(s), s.storeId, { templates: [T()], sizes }, m));
    expect(await bad([Z({ widthMm: 9.9 })])).toBe('LABEL_SIZE_INVALID');
    expect(await bad([Z({ widthMm: 110.1 })])).toBe('LABEL_SIZE_INVALID');
    expect(await bad([Z({ heightMm: 300.1 })])).toBe('LABEL_SIZE_INVALID');
    expect(await bad([Z({ gapMm: 10.5 })])).toBe('LABEL_SIZE_INVALID');
    expect(await bad([Z({ gapMm: -1 })])).toBe('LABEL_SIZE_INVALID');
    expect(await bad([Z({ widthMm: 50.55 })])).toBe('LABEL_SIZE_INVALID');
    expect(await bad([Z({ name: ' ' })])).toBe('LABEL_SIZE_INVALID');
    expect(await bad(Array.from({ length: 31 }, () => Z()))).toBe('LABEL_SIZE_INVALID');
    expect(await bad('nope')).toBe('LABEL_SIZE_INVALID');
    expect((await svc.getLabelTemplates(device(s), s.storeId)).data).toMatchObject({ templates: [], sizes: [] });
  });
  it('a cashier cannot change them, and another store cannot read them', async () => {
    const s = await seedStore(h); const o = await seedStore(h);
    expect(await code(svc.putLabelTemplates(device(s), s.storeId, { templates: [T()], sizes: [Z()] }, { employee: tok(s, 'cashier') }))).not.toBeNull();
    await svc.putLabelTemplates(device(s), s.storeId, { templates: [T()], sizes: [Z()] }, { employee: tok(s, 'manager') });
    expect((await svc.getLabelTemplates(device(o), o.storeId)).data.sizes).toEqual([]);
    const a = await r.posAuditLogModel.find({ storeId: s.storeId, action: 'label_templates_updated' }).lean();
    expect(a[0].metadata).toMatchObject({ sizesBefore: [], sizesAfter: ['Shop sticker 2x1'] });
  });
});

describe('label templates (continued)', () => {
  it('an empty list clears them', async () => {
    const s = await seedStore(h); const m = { employee: tok(s, 'manager') };
    await svc.putLabelTemplates(device(s), s.storeId, { templates: [T()] }, m);
    expect((await svc.putLabelTemplates(device(s), s.storeId, { templates: [] }, m)).data.templates).toEqual([]);
  });
});
