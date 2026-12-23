/* eslint-disable prettier/prettier */
import { PosStoreSettingsService } from './pos-store-settings.service';

describe('L6 home grid', () => {
  it('cleans tiles: type/ref required, colour and label bounded', () => {
    const t = PosStoreSettingsService.cleanTile({ type: 'product', refId: ' p1 ', label: 'x'.repeat(80), color: '#ff0000' }, 0);
    expect(t).toMatchObject({ type: 'product', refId: 'p1', color: '#ff0000' });
    expect(t.label).toHaveLength(40);
    expect(PosStoreSettingsService.cleanTile({ type: 'action', refId: 'hold', color: 'red' }, 0).color).toBeNull();
    expect(() => PosStoreSettingsService.cleanTile({ type: 'bogus', refId: 'a' }, 0)).toThrow();
    expect(() => PosStoreSettingsService.cleanTile({ type: 'product', refId: '' }, 0)).toThrow();
  });

  const make = (grid: any, rows: any[]) => {
    const saved: any[] = [];
    const r = {
      posSettingsModel: { findOne: () => ({ select: () => ({ lean: async () => ({ homeGrid: grid }) }) }), updateOne: async (...a: any[]) => { saved.push(a); } },
      saleModel: { aggregate: async () => rows }, posAuditLogModel: { create: async () => ({}) },
    };
    const svc = new PosStoreSettingsService({ repositories: r } as any, { verifyStoreOwnership: async () => ({}) } as any, { authorize: async () => ({ employeeId: 'e' }) } as any);
    return { svc, saved };
  };
  const req: any = { user: { userId: 'u' } };

  it('suggestions skip pinned products and never write', async () => {
    const { svc, saved } = make({ tiles: [{ type: 'product', refId: 'a' }], registers: { r1: [{ type: 'product', refId: 'b' }] } }, [
      { _id: 'a', name: 'A', qty: 9, sales: 3 }, { _id: 'b', name: 'B', qty: 8, sales: 3 }, { _id: 'c', name: 'C', qty: 7, sales: 2 }, { _id: null, qty: 1 },
    ]);
    const out: any = await svc.homeGridSuggestions(req, 's1');
    expect(out.data.items.map((i: any) => i.refId)).toEqual(['c']);
    expect(saved).toHaveLength(0);
  });

  it('put stores store-wide and per-register tiles, dropping bad register ids', async () => {
    const { svc, saved } = make(null, []);
    const out: any = await svc.putHomeGrid(req, 's1', { tiles: [{ type: 'category', refId: 'c1' }], registers: { r1: [{ type: 'action', refId: 'hold' }], 'bad id!': [{ type: 'action', refId: 'x' }] } }, { employee: 'tok' });
    expect(out.data.tiles).toHaveLength(1);
    expect(Object.keys(out.data.registers)).toEqual(['r1']);
    expect(saved).toHaveLength(1);
    await expect(svc.putHomeGrid(req, 's1', { tiles: new Array(61).fill({ type: 'action', refId: 'a' }) }, {})).rejects.toBeDefined();
  });
});
