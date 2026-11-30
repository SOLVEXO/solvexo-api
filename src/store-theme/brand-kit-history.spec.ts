import { StoreThemeService } from './store-theme.service';

const STORE_ID = '64b000000000000000000001';
const SELLER_ID = '64b000000000000000000002';

const kit = (primaryColor: string) => ({ primaryColor, accentColor: '#222222', bgColor: null, textColor: null, saleColor: null, locked: false });

/** The service with only the pieces the Brand Kit history code touches (no database). */
function makeService(state: { brandKit: any; brandKitHistory: any[] }) {
  const calls: any[][] = [];
  const doc = () => ({ _id: STORE_ID, isDelete: false, sellerId: SELLER_ID, brandKit: state.brandKit, brandKitHistory: state.brandKitHistory });
  const storeModel: any = {
    findById: () => {
      const q: any = Promise.resolve(doc());
      q.select = () => ({ lean: () => Promise.resolve(doc()) });
      return q;
    },
    updateOne: (...args: any[]) => { calls.push(args); return Promise.resolve({ matchedCount: 1 }); },
  };
  const service: any = Object.create(StoreThemeService.prototype);
  Object.defineProperty(service, 'storeModel', { get: () => storeModel });
  Object.defineProperty(service, 'storeThemeModel', { get: () => ({ findOneAndUpdate: () => Promise.resolve({}) }) });
  service.resolveInstance = () => Promise.resolve({ _id: 'instance-1' });
  return { service: service as StoreThemeService, calls };
}

describe('Brand Kit history', () => {
  it('keeps the kit it replaces (last 10) when something changed', async () => {
    const { service, calls } = makeService({ brandKit: kit('#111111'), brandKitHistory: [] });
    await service.saveBrandKit(STORE_ID, SELLER_ID, { primaryColor: '#e20303', accentColor: '#222222', locked: false } as any);
    const update: any = calls[0][1];
    expect(update.$push.brandKitHistory.$slice).toBe(-10);
    expect(update.$push.brandKitHistory.$each[0].kit.primaryColor).toBe('#111111');
    expect(update.$set.brandKit.primaryColor).toBe('#e20303');
  });

  it('does not add a history entry when nothing changed, or when there was no kit before', async () => {
    const same = makeService({ brandKit: kit('#111111'), brandKitHistory: [] });
    await same.service.saveBrandKit(STORE_ID, SELLER_ID, { primaryColor: '#111111', accentColor: '#222222', locked: false } as any);
    expect((same.calls[0][1] as any).$push === undefined).toBe(true);

    const first = makeService({ brandKit: null, brandKitHistory: [] });
    await first.service.saveBrandKit(STORE_ID, SELLER_ID, { primaryColor: '#111111', accentColor: '#222222', locked: false } as any);
    expect((first.calls[0][1] as any).$push === undefined).toBe(true);
  });

  it('lists earlier kits newest first', async () => {
    const { service } = makeService({
      brandKit: kit('#e20303'),
      brandKitHistory: [
        { savedAt: new Date('2026-01-01T00:00:00Z'), kit: kit('#111111') },
        { savedAt: new Date('2026-02-01T00:00:00Z'), kit: kit('#333333') },
      ],
    });
    const res: any = await service.getBrandKitHistory(STORE_ID, SELLER_ID);
    expect(res.data.map((h: any) => h.kit.primaryColor)).toEqual(['#333333', '#111111']);
    expect(res.data[0].savedAt).toBe('2026-02-01T00:00:00.000Z');
  });

  it('restores a chosen kit through the normal save, and the kit it replaces is kept too', async () => {
    const { service, calls } = makeService({
      brandKit: kit('#e20303'),
      brandKitHistory: [{ savedAt: new Date('2026-01-01T00:00:00Z'), kit: kit('#111111') }],
    });
    await service.restoreBrandKit(STORE_ID, SELLER_ID, '2026-01-01T00:00:00.000Z');
    const update: any = calls[0][1];
    expect(update.$set.brandKit.primaryColor).toBe('#111111');
    expect(update.$push.brandKitHistory.$each[0].kit.primaryColor).toBe('#e20303');
  });

  it('refuses an entry that no longer exists', async () => {
    const { service } = makeService({ brandKit: kit('#e20303'), brandKitHistory: [] });
    await expect(service.restoreBrandKit(STORE_ID, SELLER_ID, '2020-01-01T00:00:00.000Z')).rejects.toThrow('no longer available');
  });
});
