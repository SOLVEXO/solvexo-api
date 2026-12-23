import { PosInsightsService } from './pos-insights.service';

describe('L11 end-of-day e-mail', () => {
  it('validates the opt-in: a valid address is needed to switch it on; hour defaults to 21', () => {
    expect(() => PosInsightsService.cleanEmailPrefs({ enabled: true, to: 'nope' })).toThrow();
    expect(PosInsightsService.cleanEmailPrefs({ enabled: true, to: ' Owner@Shop.com ' })).toEqual({ enabled: true, to: 'owner@shop.com', hour: 21 });
    expect(PosInsightsService.cleanEmailPrefs({ enabled: false, to: '', hour: 8 })).toEqual({ enabled: false, to: null, hour: 8 });
    expect(PosInsightsService.cleanEmailPrefs({ enabled: true, to: 'a@b.co', hour: 40 }).hour).toBe(21);
  });

  it("reads the store's local day and hour", () => {
    expect(PosInsightsService.localParts('Asia/Karachi', new Date('2026-12-23T16:30:00Z'))).toEqual({ day: '2026-12-23', hour: 21 });
    expect(PosInsightsService.localParts('Asia/Karachi', new Date('2026-12-23T19:30:00Z'))).toEqual({ day: '2026-12-24', hour: 0 });
  });

  function build(rows: any[], sendOk = true) {
    const updates: any[] = [];
    const settings = {
      find: () => ({ select: () => ({ limit: () => ({ lean: async () => rows }) }) }),
      updateOne: async (f: any, u: any) => { updates.push([f, u]); return { modifiedCount: 1 }; },
    };
    const db: any = { repositories: { posSettingsModel: settings, storeModel: { findById: () => ({ select: () => ({ lean: async () => ({ timezone: 'Asia/Karachi', name: 'Shop' }) }) }) } } };
    const email: any = { sendMail: jest.fn(async () => sendOk) };
    const svc: any = new PosInsightsService(db, { storeTz: async () => 'Asia/Karachi' } as any, {} as any, email, {} as any);
    svc.summaryCore = async () => ({ data: { storeName: 'Shop', text: 'Shop — today: 3 sales.' } });
    return { svc, email, updates };
  }
  const row = (o: any = {}) => ({ _id: 'x', storeId: 's1', insightsEmail: { enabled: true, to: 'o@shop.com', hour: 21, lastSentDate: null, ...o } });

  it('sends once, at the chosen local hour, and not again the same day', async () => {
    const { svc, email } = build([row()]);
    expect(await svc.sendDue(new Date('2026-12-23T16:10:00Z'))).toEqual({ sent: 1, failed: 0 });
    expect(email.sendMail).toHaveBeenCalledTimes(1);
    const again = build([row({ lastSentDate: '2026-12-23' })]);
    expect(await again.svc.sendDue(new Date('2026-12-23T16:10:00Z'))).toEqual({ sent: 0, failed: 0 });
    expect(again.email.sendMail).not.toHaveBeenCalled();
  });

  it('does nothing at another hour, and a failed send releases the claim', async () => {
    const other = build([row()]);
    expect(await other.svc.sendDue(new Date('2026-12-23T10:10:00Z'))).toEqual({ sent: 0, failed: 0 });
    const bad = build([row()], false);
    expect(await bad.svc.sendDue(new Date('2026-12-23T16:10:00Z'))).toEqual({ sent: 0, failed: 1 });
    expect(bad.updates[bad.updates.length - 1][1]).toEqual({ $set: { 'insightsEmail.lastSentDate': null } });
  });
});
