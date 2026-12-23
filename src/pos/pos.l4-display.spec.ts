import { PosDisplayService } from './pos-display.service';

function make() {
  const store = new Map<string, string>();
  const redis: any = { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: string) => { store.set(k, v); } };
  return { svc: new PosDisplayService(redis), store };
}
const st = (seq: number, extra: any = {}) => JSON.stringify({ v: 1, seq, mode: 'cart', lines: [], ...extra });

describe('L4 customer display relay', () => {
  it('rejects a bad pairing code, a non-JSON or oversize state, and an unknown version', async () => {
    const { svc } = make();
    await expect(svc.publish('s1', '12', st(1))).rejects.toThrow();
    await expect(svc.publish('s1', '123456', 'not json')).rejects.toThrow();
    await expect(svc.publish('s1', '123456', JSON.stringify({ v: 2, seq: 1 }))).rejects.toThrow();
    await expect(svc.publish('s1', '123456', st(1, { pad: 'x'.repeat(17000) }))).rejects.toThrow();
  });

  it('keeps the newest state: an older late message is ignored, a restarted till (seq 1) is accepted', async () => {
    const { svc, store } = make();
    await svc.publish('s1', '123456', st(5));
    expect((await svc.publish('s1', '123456', st(4))).data.accepted).toBe(false);
    expect(store.get('posdisplay:s1:123456')).toBe(st(5));
    expect((await svc.publish('s1', '123456', st(1))).data.accepted).toBe(true);
  });

  it('a pair id is scoped to its store', async () => {
    const { svc } = make();
    await svc.publish('s1', '123456', st(3));
    expect((await svc.poll('s2', '123456', 0, 0)).data.state).toBeNull();
    expect((await svc.poll('s1', '123456', 0, 0)).data.state).toBe(st(3));
  });

  it('polling returns only what is newer, and waits for it', async () => {
    const { svc } = make();
    await svc.publish('s1', '123456', st(3));
    expect((await svc.poll('s1', '123456', 3, 0)).data.state).toBeNull();
    let n = 0;
    const sleep = async () => { if (++n === 2) await svc.publish('s1', '123456', st(4)); };
    expect((await svc.poll('s1', '123456', 3, 5000, sleep)).data.state).toBe(st(4));
  });
});
