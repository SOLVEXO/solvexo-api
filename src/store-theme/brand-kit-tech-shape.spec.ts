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
