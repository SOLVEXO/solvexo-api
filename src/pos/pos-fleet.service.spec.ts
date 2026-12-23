/* eslint-disable prettier/prettier */
import { compareVersions, PosFleetService } from './pos-fleet.service';

const chain = (v: any) => { const c: any = { select: () => c, sort: () => c, limit: () => c, lean: async () => v }; return c; };

describe('L12 fleet', () => {
  it('compares versions numerically', () => {
    expect(compareVersions('1.0.10', '1.0.9')).toBe(1);
    expect(compareVersions('1.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.2.0', '1.10.0')).toBe(-1);
  });

  it('heartbeat stores what the till reports (location rounded) and answers a pending remote sign-out once', async () => {
    const updates: any[] = [];
    let pending = new Date();
    const dev = { findOneAndUpdate: (_f: any, u: any) => { updates.push(u.$set); return chain({ forceLogoutAt: pending }); }, updateOne: async (_f: any, u: any) => { if (u.$set.forceLogoutAt === null) pending = null as any; } };
    const svc = new PosFleetService({ repositories: { posDeviceModel: dev } } as any, {} as any);
    const req = { user: { posDevice: { deviceId: 'd1', storeId: 's1' } } };
    const a: any = await svc.heartbeat(req, { appVersion: '1.0.5', queueSize: 7, lat: 24.86012, lng: 67.00109, employeeName: 'Ali' });
    expect(a.data.forceLogout).toBe(true);
    expect(updates[0]).toMatchObject({ appVersion: '1.0.5', queueSize: 7, geoLat: 24.86, geoLng: 67, lastEmployeeName: 'Ali' });
    await expect(svc.heartbeat({ user: {} }, {})).rejects.toBeDefined();
  });

  it('fleet list flags online / outdated devices and sums the queues', async () => {
    const now = Date.now();
    const rows = [
      { _id: 'a', name: 'Till 1', status: 'active', appVersion: '1.0.5', lastSeenAt: new Date(now - 60_000), queueSize: 2 },
      { _id: 'b', name: 'Till 2', status: 'active', appVersion: '1.0.4', lastSeenAt: new Date(now - 3_600_000), queueSize: 5 },
      { _id: 'c', name: 'Old', status: 'revoked', appVersion: '1.0.9', lastSeenAt: new Date(now) },
    ];
    const r = { storeModel: { findOne: () => chain({ _id: 's' }) }, posDeviceModel: { find: () => chain(rows) } };
    const out: any = await new PosFleetService({ repositories: r } as any, {} as any).fleet('u', 's');
    expect(out.data.newestVersion).toBe('1.0.5');
    expect(out.data.devices.map((d: any) => [d.id, d.online, d.outdated])).toEqual([['a', true, false], ['b', false, true], ['c', false, false]]);
    expect(out.data.summary).toEqual({ total: 3, online: 1, outdated: 1, queued: 7 });
  });

  it('what\'s new: only notes newer than the installed version, newest first', async () => {
    const notes = [{ _id: '3', version: '1.0.6', title: 'C', items: [], publishedAt: 3 }, { _id: '2', version: '1.0.5', title: 'B', items: ['x'], publishedAt: 2 }, { _id: '1', version: '1.0.4', title: 'A', items: [], publishedAt: 1 }];
    const svc = new PosFleetService({ repositories: {} } as any, { find: () => chain(notes) } as any);
    expect(((await svc.whatsNew('1.0.4')) as any).data.items.map((n: any) => n.version)).toEqual(['1.0.6', '1.0.5']);
    expect(((await svc.whatsNew()) as any).data.items).toHaveLength(3);
  });
});
