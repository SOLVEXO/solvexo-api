import { StoreThemeService } from './store-theme.service';

const STORE_ID = '64b000000000000000000001';
const SELLER_ID = '64b000000000000000000002';

/** The service with only what saveBrandKit touches (no database); records the draft update it sends. */
function makeService(themeDefinitionId: string) {
  const themeUpdates: any[] = [];
  const storeModel: any = {
    findById: () => {
      const doc = { _id: STORE_ID, isDelete: false, sellerId: SELLER_ID, brandKit: null, brandKitHistory: [] };
      const q: any = Promise.resolve(doc);
      q.select = () => ({ lean: () => Promise.resolve(doc) });
      return q;
    },
    updateOne: () => Promise.resolve({ matchedCount: 1 }),
  };
  const service: any = Object.create(StoreThemeService.prototype);
  Object.defineProperty(service, 'storeModel', { get: () => storeModel });
  Object.defineProperty(service, 'storeThemeModel', { get: () => ({ findOneAndUpdate: (...args: any[]) => { themeUpdates.push(args); return Promise.resolve({}); } }) });
  service.resolveInstance = () => Promise.resolve({ _id: 'instance-1', themeDefinitionId });
  return { service: service as StoreThemeService, themeUpdates };
}

const colours = { primaryColor: '#e20303', accentColor: '#222222', locked: false };

describe('Brand Kit corner radius on the Tech theme', () => {
  it('switches Tech to the "brand" shape when the kit sets a corner radius', async () => {
    const { service, themeUpdates } = makeService('theme-04-tech');
    await service.saveBrandKit(STORE_ID, SELLER_ID, { ...colours, buttonRadius: 'none' } as any);
    const set = themeUpdates[0][1].$set;
    expect(set['draft.theme.buttonRadius']).toBe('none');
    expect(set['draft.theme.themeSettings.techShape']).toBe('brand');
  });

  it('leaves Tech\'s own shape alone when the kit has no corner radius', async () => {
    const { service, themeUpdates } = makeService('theme-04-tech');
    await service.saveBrandKit(STORE_ID, SELLER_ID, { ...colours, headingFont: 'Oswald' } as any);
    const set = themeUpdates[0][1].$set;
    expect(set['draft.theme.headingFont']).toBe('Oswald');
    expect(set['draft.theme.themeSettings.techShape']).toBe(undefined);
  });

  it('never touches the shape of other themes', async () => {
    const { service, themeUpdates } = makeService('theme-03-fashion');
    await service.saveBrandKit(STORE_ID, SELLER_ID, { ...colours, buttonRadius: 'none', productCardRadius: 'large' } as any);
    const set = themeUpdates[0][1].$set;
    expect(set['draft.theme.buttonRadius']).toBe('none');
    expect(set['draft.theme.themeSettings.techShape']).toBe(undefined);
  });
});

/** The service with a stored kit, to check what a theme install/activate gets laid over it. */
function makeServiceWithKit(kit: Record<string, any> | null) {
  const storeModel: any = {
    findById: () => {
      const doc = { _id: STORE_ID, isDelete: false, sellerId: SELLER_ID, brandKit: kit };
      const q: any = Promise.resolve(doc);
      q.select = () => ({ lean: () => Promise.resolve(doc) });
      return q;
    },
  };
  const service: any = Object.create(StoreThemeService.prototype);
  Object.defineProperty(service, 'storeModel', { get: () => storeModel });
  return service as { overlayBrandKit: (storeId: string, theme: Record<string, any>, themeDefinitionId?: string) => Promise<Record<string, any>> };
}

describe('A locked Brand Kit follows the seller to a new theme', () => {
  const lockedKit = { primaryColor: '#e20303', accentColor: '#222222', locked: true, headingFont: 'Oswald', buttonRadius: 'none', buttonCase: 'uppercase' };

  it('lays colours, font and corners over the new theme (Maison)', async () => {
    const out = await makeServiceWithKit(lockedKit).overlayBrandKit(STORE_ID, { primaryColor: '#000000', buttonRadius: 'full', themeSettings: { x: 1 } }, 'theme-03-fashion');
    expect(out.primaryColor).toBe('#e20303');
    expect(out.headingFont).toBe('Oswald');
    expect(out.buttonRadius).toBe('none');
    expect(out.buttonCase).toBe('uppercase');
    expect(out.themeSettings).toEqual({ x: 1 });
  });

  it('on Tech it also switches the Shape to "brand" and keeps the theme\'s other settings', async () => {
    const out = await makeServiceWithKit(lockedKit).overlayBrandKit(STORE_ID, { themeSettings: { techTopBar: 'hide' } }, 'theme-04-tech');
    expect(out.buttonRadius).toBe('none');
    expect(out.themeSettings).toEqual({ techTopBar: 'hide', techShape: 'brand' });
  });

  it('does nothing when the kit is not locked or there is no kit', async () => {
    const theme = { primaryColor: '#000000', buttonRadius: 'full' };
    expect(await makeServiceWithKit({ ...lockedKit, locked: false }).overlayBrandKit(STORE_ID, theme, 'theme-04-tech')).toBe(theme);
    expect(await makeServiceWithKit(null).overlayBrandKit(STORE_ID, theme, 'theme-04-tech')).toBe(theme);
  });
});
