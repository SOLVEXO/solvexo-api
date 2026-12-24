/* eslint-disable prettier/prettier */
process.env.SEO_TOKEN_ENCRYPTION_KEY = process.env.SEO_TOKEN_ENCRYPTION_KEY || 'a'.repeat(64);

import { SeoIntegrationsService } from './seo-integrations.service';

function makeService(opts: { owns?: boolean; choices?: any[]; listFails?: boolean } = {}) {
  const store: Record<string, string> = {};
  const redis: any = {
    set: async (k: string, v: string) => { store[k] = v; },
    get: async (k: string) => store[k] ?? null,
    del: async (k: string) => { delete store[k]; },
  };
  let exchanged = 0;
  const gsc: any = {
    provider: 'gsc',
    exchangeCodeForTokens: async () => { exchanged += 1; return { accessToken: 'acc', refreshToken: 'ref', expiresAt: new Date(Date.now() + 3600_000) }; },
    listChoices: async () => { if (opts.listFails) throw new Error('boom'); return opts.choices ?? [{ id: 'https://shop.solvexo.store/', label: 'shop.solvexo.store' }]; },
    verifyOwnership: async () => opts.owns !== false,
  };
  const saved: any[] = [];
  const db: any = { repositories: { seoIntegrationModel: {
    findOneAndUpdate: async (_f: any, u: any) => { saved.push(u.$set); return { _id: { toString: () => 'i1' }, status: 'connected' }; },
  } } };
  const log: any = { log: async () => undefined };
  const svc = new SeoIntegrationsService(db, log, gsc, {} as any, {} as any, {} as any, redis);
  return { svc, store, saved, exchanged: () => exchanged };
}

const scope = { scope: 'store' as const, storeId: 's1', sellerId: 'sel1' };
const actor = { id: 'u1', role: 'seller' };

describe('SeoIntegrationsService picker (prepare + connect with a handle)', () => {
  it('exchanges the Google code once, returns the list and keeps the tokens encrypted in Redis', async () => {
    const { svc, store, exchanged } = makeService();
    const res = await svc.prepare(scope, 'gsc', 'code1', 'https://x/cb');
    expect(exchanged()).toBe(1);
    expect(res.options.length).toBe(1);
    expect(res.handle.length).toBeGreaterThan(20);
    const raw = store[`seo-connect-pending:${res.handle}`];
    expect(raw).toBeTruthy();
    expect(raw.includes('"acc"')).toBe(false); // the access token is not stored in clear text
  });

  it('connect with the handle saves the connection without using the code again, then the handle is gone', async () => {
    const { svc, store, saved, exchanged } = makeService();
    const { handle } = await svc.prepare(scope, 'gsc', 'code1', 'https://x/cb');
    const out = await svc.connect(scope, 'gsc', undefined, 'https://x/cb', 'https://shop.solvexo.store/', actor, handle);
    expect(out.success).toBe(true);
    expect(exchanged()).toBe(1);
    expect(saved[0].config.siteIdentifier).toBe('https://shop.solvexo.store/');
    expect(store[`seo-connect-pending:${handle}`]).toBe(undefined);
  });

  it('a failed site check keeps the handle so the seller can pick another site', async () => {
    const { svc, store } = makeService({ owns: false });
    const { handle } = await svc.prepare(scope, 'gsc', 'code1', 'https://x/cb');
    let failed = false;
    try { await svc.connect(scope, 'gsc', undefined, 'https://x/cb', 'https://other/', actor, handle); } catch { failed = true; }
    expect(failed).toBe(true);
    expect(store[`seo-connect-pending:${handle}`]).toBeTruthy();
  });

  it('a handle made for another store or provider is refused', async () => {
    const { svc } = makeService();
    const { handle } = await svc.prepare(scope, 'gsc', 'code1', 'https://x/cb');
    let msg = '';
    try { await svc.connect({ scope: 'store', storeId: 'OTHER', sellerId: 'x' }, 'gsc', undefined, 'https://x/cb', 'https://shop.solvexo.store/', actor, handle); } catch (e: any) { msg = String(e.message); }
    expect(msg.includes('different connection')).toBe(true);
  });

  it('an unknown or expired handle asks to start again', async () => {
    const { svc } = makeService();
    let msg = '';
    try { await svc.connect(scope, 'gsc', undefined, 'https://x/cb', 'https://s/', actor, 'nope'); } catch (e: any) { msg = String(e.message); }
    expect(msg.includes('expired')).toBe(true);
  });

  it('a list that fails still returns a handle with no options (the page falls back to the typed field)', async () => {
    const { svc } = makeService({ listFails: true });
    const res = await svc.prepare(scope, 'gsc', 'code1', 'https://x/cb');
    expect(res.options.length).toBe(0);
    expect(res.handle.length).toBeGreaterThan(20);
  });
});
