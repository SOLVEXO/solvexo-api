/* eslint-disable prettier/prettier */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
import { FakeModel } from '../digital-access/testing/fake-db.kit-spec';
import { PopupsBannersService } from './popups-banners.service';
import { SignupFormMigrationService, popupFromSignupForm } from './signup-form-migration.service';
import { cleanCampaignInput } from './campaign-validate.util';

const STORE = 'c'.repeat(24);
const form = (over: any = {}) => ({ _id: 'f1', storeId: STORE, enabled: true, migratedToPopupsAt: null, heading: 'Get 10% off', body: 'Join us', buttonLabel: 'Subscribe', successHeading: 'Thanks!', successMessage: 'You are in.', discountCode: 'WELCOME10', showAfterPageViews: 2, delaySeconds: 5, exitIntent: false, teaser: true, teaserText: 'Get 10% off', views: 40, submissions: 7, ...over });

describe('Forms -> Popups & banners', () => {
  it('the converted popup passes the real validator and keeps the old behaviour', () => {
    const p = popupFromSignupForm(form());
    const c = cleanCampaignInput(p, false) as any;
    expect(c.kind).toBe('popup');
    expect(c.design.minimizable).toBe(true);
    expect(c.design.blocks.map((b: any) => b.type)).toEqual(['heading', 'text', 'email_form']);
    expect(c.design.blocks[2].props.successCode).toBe('WELCOME10');
    expect(c.rules.trigger).toBe('delay');
    expect(c.rules.delaySec).toBe(5);
    expect(c.rules.minPageViews).toBe(2);
    expect(c.rules.frequency.mode).toBe('once');
  });
  it('exit intent with no delay becomes an exit trigger; no teaser stays off; no code adds none', () => {
    const c = cleanCampaignInput(popupFromSignupForm(form({ exitIntent: true, delaySeconds: 0, teaser: false, discountCode: null })), false) as any;
    expect(c.rules.trigger).toBe('exit');
    expect(c.design.minimizable).toBe(undefined);
    expect(c.design.blocks[2].props.successCode).toBe(undefined);
  });
  it('moves an enabled form once: popup is live with the old numbers, the old form is switched off', async () => {
    const forms = new FakeModel(); const camps = new FakeModel();
    (forms as any).find = () => ({ limit: () => ({ lean: async () => forms.rows.filter((r) => r.enabled && !r.migratedToPopupsAt).map((r) => ({ ...r })) }) });
    (forms as any).findOneAndUpdate = (f: any, u: any) => { const r = forms.rows.find((x) => x._id === f._id && x.enabled === f.enabled && !x.migratedToPopupsAt); const before = r ? { ...r } : null; if (r) Object.assign(r, u.$set); return { lean: async () => before }; };
    forms.rows.push(form());
    const svc = new SignupFormMigrationService(camps as any, { repositories: { signupFormModel: forms } } as any);
    expect(await svc.run()).toEqual({ moved: 1, failed: 0 });
    expect(camps.rows.length).toBe(1);
    expect(camps.rows[0].status).toBe('live');
    expect(camps.rows[0].stats.conversions).toBe(7);
    expect(forms.rows[0].enabled).toBe(false);
    expect(await svc.run()).toEqual({ moved: 0, failed: 0 });
    expect(camps.rows.length).toBe(1);
  });
});

describe('sign-up code is only given to someone who signed up', () => {
  const live = { _id: 'e'.repeat(24), status: 'live', design: { blocks: [{ type: 'email_form', props: { successCode: 'WELCOME10' } }] } };
  function setup(coupons: any[] = [{ storeId: STORE, code: 'WELCOME10' }]) {
    const model = new FakeModel();
    (model as any).findOne = () => ({ select: () => ({ lean: async () => live }) });
    (model as any).find = () => ({ sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [{ ...live, kind: 'popup', rules: {}, updatedAt: new Date() }] }) }) }) });
    const couponModel = { exists: async (f: any) => coupons.some((c) => c.storeId === f.storeId && c.code === f.code) };
    const storeModel = { findById: () => ({ select: () => ({ lean: async () => ({ timezone: 'UTC' }) }) }) };
    const calls: any[] = [];
    const newsletter: any = { subscribe: async (email: string, o: any) => { calls.push([email, o]); return { message: 'ok', data: { pendingConfirmation: false } }; } };
    const svc = new PopupsBannersService(model as any, { repositories: { couponModel, storeModel } } as any, undefined, newsletter);
    return { svc, calls };
  }
  it('the public list hides the code and flags it instead', async () => {
    const { svc } = setup();
    const r: any = await svc.listPublic(STORE);
    const p = r.data[0].design.blocks[0].props;
    expect(p.successCode).toBe(undefined);
    expect(p.hasSuccessCode).toBe(true);
  });
  it('subscribing returns the code and records the signup; a bad email is refused', async () => {
    const { svc, calls } = setup();
    const r: any = await svc.subscribe(STORE, live._id, 'a@x.com');
    expect(r.data.discountCode).toBe('WELCOME10');
    expect(calls[0][1]).toEqual({ storeId: STORE, source: 'store_popup' });
    await expect(svc.subscribe(STORE, live._id, 'nope')).rejects.toThrow();
  });
  it('a seller cannot save a code that does not exist or is inactive', async () => {
    const { svc } = setup([]);
    const db: any = (svc as any).databaseService;
    db.repositories.storeModel.findOne = () => ({ lean: async () => ({ _id: STORE, sellerId: 's1' }) });
    await expect((svc as any).assertCodes(STORE, { blocks: [{ type: 'email_form', props: { successCode: 'NOPE' } }] })).rejects.toThrow(/not an active discount code/);
  });
});
