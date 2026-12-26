/* eslint-disable prettier/prettier */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
import { FakeModel } from '../digital-access/testing/fake-db.kit-spec';
import { PopupsBannersService } from './popups-banners.service';
import { cleanCampaignInput } from './campaign-validate.util';

const SEG_A = 'a'.repeat(24);
const SEG_B = 'b'.repeat(24);
const STORE = 'c'.repeat(24);

function setup(members: Record<string, string[]>) {
  const model = new FakeModel();
  (model as any).find = () => ({ select: () => ({ limit: () => ({ lean: async () => model.rows.filter((r) => r.status === 'live' && r.rules?.audience?.segmentId) }) }) });
  const segments = { isMember: async (_s: string, seg: string, user: string) => { if (seg === SEG_B) throw new Error('broken'); return (members[seg] ?? []).includes(user); } };
  const db: any = { repositories: { customerSegmentModel: { exists: async (f: any) => f._id === SEG_A && f.storeId === STORE } } };
  const svc = new PopupsBannersService(model as any, db, segments as any);
  return { svc, model };
}
const live = (id: string, seg: string | null) => ({ _id: id, status: 'live', rules: { audience: seg ? { segmentId: seg } : {} } });

describe('popup segment targeting', () => {
  it('validation accepts a 24-hex segment id and refuses anything else', () => {
    const ok = cleanCampaignInput({ name: 'x', kind: 'popup', rules: { audience: { segmentId: SEG_A } } }, false);
    expect((ok.rules as any).audience.segmentId).toBe(SEG_A);
    expect(() => cleanCampaignInput({ name: 'x', kind: 'popup', rules: { audience: { segmentId: 'nope' } } }, false)).toThrow();
  });
  it('returns only the segments the customer is in, ignoring a broken one', async () => {
    const { svc, model } = setup({ [SEG_A]: ['u1'] });
    model.rows.push(live('p1', SEG_A), live('p2', SEG_B), live('p3', null));
    expect(await svc.mySegmentMatches(STORE, 'u1')).toEqual({ segmentIds: [SEG_A] });
    expect(await svc.mySegmentMatches(STORE, 'u2')).toEqual({ segmentIds: [] });
  });
  it('a guest (no customer id) matches nothing', async () => {
    const { svc, model } = setup({ [SEG_A]: ['u1'] });
    model.rows.push(live('p1', SEG_A));
    expect(await svc.mySegmentMatches(STORE, '')).toEqual({ segmentIds: [] });
  });
  it('a popup cannot point at another store\'s segment', async () => {
    const { svc } = setup({});
    await expect(svc.create('d'.repeat(24), 'seller', { name: 'x', kind: 'popup', rules: { audience: { segmentId: SEG_A } } } as any)).rejects.toThrow();
  });
});
