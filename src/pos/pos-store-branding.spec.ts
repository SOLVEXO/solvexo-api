import { PosStoreSettingsService } from './pos-store-settings.service';

/** The till's store branding: same source as the web storefront header, live theme only, and a stamp that moves when ANY input moves. */
describe('PosStoreSettingsService.getBranding', () => {
  const t = (iso: string) => new Date(iso);
  const make = (store: any, theme: any) => {
    const db: any = { repositories: {
      storeModel: { findOne: () => ({ select: () => ({ lean: async () => store }) }) },
      storeThemeModel: { findOne: jest.fn(() => ({ select: () => ({ lean: async () => theme }) })) },
    } };
    const pos: any = { verifyStoreOwnership: jest.fn(async () => undefined) };
    return { svc: new PosStoreSettingsService(db, pos, {} as any), db, pos };
  };
  const get = async (store: any, theme: any) => (await make(store, theme).svc.getBranding({ user: { userId: 'u1' } }, 's1')).data;

  it('uses Store.name and Store.logo when the header logo is the store logo', async () => {
    const d = await get({ name: 'Corner Bakery', logo: 'https://cdn/store.png', updatedAt: t('2026-01-01') }, { header: { logoSource: 'store', customLogoUrl: 'https://cdn/custom.png' } });
    expect(d).toMatchObject({ storeId: 's1', displayName: 'Corner Bakery', logoUrl: 'https://cdn/store.png' });
  });

  it('uses the header custom logo when logoSource is custom, and falls back to the store logo when that is blank', async () => {
    expect((await get({ name: 'A', logo: 'https://cdn/store.png', updatedAt: t('2026-01-01') }, { header: { logoSource: 'custom', customLogoUrl: 'https://cdn/custom.png' } })).logoUrl).toBe('https://cdn/custom.png');
    expect((await get({ name: 'A', logo: 'https://cdn/store.png', updatedAt: t('2026-01-01') }, { header: { logoSource: 'custom', customLogoUrl: '  ' } })).logoUrl).toBe('https://cdn/store.png');
    expect((await get({ name: 'A', logo: null, updatedAt: t('2026-01-01') }, null)).logoUrl).toBeNull();
  });

  it('updatedAt is the max of the store and the live theme publish time — either one moving moves it', async () => {
    const store = { name: 'A', logo: null, updatedAt: t('2026-02-01T00:00:00Z') };
    expect((await get(store, { header: {}, lastPublishedAt: t('2026-03-01T00:00:00Z'), updatedAt: t('2026-04-01T00:00:00Z') })).updatedAt).toBe('2026-03-01T00:00:00.000Z'); // draft saves (updatedAt) do not count
    expect((await get({ ...store, updatedAt: t('2026-05-01T00:00:00Z') }, { header: {}, lastPublishedAt: t('2026-03-01T00:00:00Z') })).updatedAt).toBe('2026-05-01T00:00:00.000Z');
    expect((await get(store, { header: {}, updatedAt: t('2026-02-15T00:00:00Z') })).updatedAt).toBe('2026-02-15T00:00:00.000Z'); // a theme never published: its own updatedAt
  });

  it('reads only the ACTIVE theme and checks the store belongs to the caller', async () => {
    const { svc, db, pos } = make({ name: 'A', logo: null, updatedAt: t('2026-01-01') }, null);
    await svc.getBranding({ user: { userId: 'u1' } }, 's1');
    expect(pos.verifyStoreOwnership).toHaveBeenCalledWith('s1', 'u1');
    expect(db.repositories.storeThemeModel.findOne).toHaveBeenCalledWith({ storeId: 's1', status: 'active' });
  });
});
