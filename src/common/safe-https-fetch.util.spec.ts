/* eslint-disable prettier/prettier */
import { SafeFetchError, assertPublicHostname, assertSafeHttpsUrl, safeHttpsGet } from './safe-https-fetch.util';
import { safeLookup } from '../products/remote-file-ingest.util';

const resolver = (map: Record<string, string[]>) => (async (host: string) => {
  if (!map[host]) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  return map[host].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
}) as any;

describe('safe https fetch (SSRF guard for user-typed sites)', () => {
  it('accepts a public https address on the standard port only', () => {
    expect(assertSafeHttpsUrl('https://shop.example.com/wp-json/').hostname).toBe('shop.example.com');
    for (const bad of ['http://shop.example.com', 'ftp://shop.example.com', 'https://u:p@shop.example.com', 'https://shop.example.com:8443', 'not a url']) {
      expect(() => assertSafeHttpsUrl(bad)).toThrow(SafeFetchError);
    }
  });

  it('refuses private, loopback, link-local and cloud-metadata addresses, typed or resolved', async () => {
    for (const h of ['127.0.0.1', '10.1.2.3', '192.168.0.10', '172.16.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '[::1]', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
      await expect(assertPublicHostname(h, resolver({}))).rejects.toMatchObject({ kind: 'blocked' });
    }
    for (const h of ['localhost', 'db.internal', 'printer.local', 'intranet']) {
      await expect(assertPublicHostname(h, resolver({}))).rejects.toMatchObject({ kind: 'blocked' });
    }
    // A public-looking name whose DNS answer is private (DNS rebinding / internal names) is refused too.
    await expect(assertPublicHostname('evil.example', resolver({ 'evil.example': ['93.184.216.34', '10.0.0.7'] }))).rejects.toMatchObject({ kind: 'blocked' });
    await expect(assertPublicHostname('meta.example', resolver({ 'meta.example': ['169.254.169.254'] }))).rejects.toMatchObject({ kind: 'blocked' });
    await expect(assertPublicHostname('nowhere.example', resolver({}))).rejects.toMatchObject({ kind: 'not_found' });
    await expect(assertPublicHostname('shop.example', resolver({ 'shop.example': ['93.184.216.34'] }))).resolves.toBeUndefined();
  });

  it('checks the address actually connected to (not only the first lookup)', (done) => {
    // safeLookup is what the https request uses: it refuses a private answer at connection time.
    safeLookup('localhost', {}, (err: any) => {
      expect(String(err?.message)).toMatch(/private address/);
      done();
    });
  });

  it('never fetches plain http or a private host', async () => {
    await expect(safeHttpsGet('http://shop.example.com/')).rejects.toMatchObject({ kind: 'bad_url' });
    await expect(safeHttpsGet('https://127.0.0.1/wp-json/')).rejects.toMatchObject({ kind: 'blocked' });
    await expect(safeHttpsGet('https://169.254.169.254/latest/meta-data/')).rejects.toMatchObject({ kind: 'blocked' });
  });
});
