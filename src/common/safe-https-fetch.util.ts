/* eslint-disable prettier/prettier */
/**
 * GET over https to a host a user typed (e.g. a seller's WordPress site), without letting that host be a way into our
 * own network: https only, no credentials in the URL, the default port only, never localhost / private / link-local /
 * cloud-metadata addresses (checked on the DNS answer used for the connection itself, so a DNS answer that changes
 * between a check and the connection cannot slip through), redirects are NOT followed (the caller decides), and the
 * body is capped and timed out.
 *
 * Reuses the address rules of the SMTP host guard (isPrivateIp) and the connection-time lookup of the remote file
 * import (safeLookup).
 */
import { lookup } from 'dns/promises';
import { request as httpsRequest } from 'https';
import { isIP } from 'net';
import { isPrivateIp } from '../notifications/smtp-host-guard.util';
import { safeLookup } from '../products/remote-file-ingest.util';

export type SafeFetchErrorKind = 'blocked' | 'not_found' | 'unreachable' | 'timeout' | 'tls' | 'too_large' | 'bad_url';

export class SafeFetchError extends Error {
  constructor(readonly kind: SafeFetchErrorKind, message: string) { super(message); }
}

export interface SafeResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<any>;
}

const LOCAL_NAMES = /(^|\.)(localhost|local|internal|localdomain|home\.arpa|lan|intranet|corp)$/i;

/** Refuses a host that is, or resolves to, a non-public address. Throws SafeFetchError. */
export async function assertPublicHostname(hostname: string, resolve: typeof lookup = lookup): Promise<void> {
  const host = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) throw new SafeFetchError('bad_url', 'No host given.');
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new SafeFetchError('blocked', 'That address is private.');
    return;
  }
  if (LOCAL_NAMES.test(host) || !host.includes('.')) throw new SafeFetchError('blocked', 'That address is private.');
  let addrs: { address: string }[];
  try { addrs = await resolve(host, { all: true }); } catch { throw new SafeFetchError('not_found', `${host} could not be found.`); }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new SafeFetchError('blocked', 'That address is private.');
}

/** Checks a URL's shape: https, no user:password, default port. Returns the parsed URL. */
export function assertSafeHttpsUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new SafeFetchError('bad_url', 'Not a valid web address.'); }
  if (u.protocol !== 'https:') throw new SafeFetchError('bad_url', 'Only https addresses are allowed.');
  if (u.username || u.password) throw new SafeFetchError('bad_url', 'The address must not contain a username or password.');
  if (u.port && u.port !== '443') throw new SafeFetchError('bad_url', 'Only the standard https port is allowed.');
  return u;
}

const TLS_CODES = /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i;

/** One GET. 3xx responses are returned as they are (with their Location header), never followed. */
export async function safeHttpsGet(
  rawUrl: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number } = {},
): Promise<SafeResponse> {
  const url = assertSafeHttpsUrl(rawUrl);
  await assertPublicHostname(url.hostname);
  const maxBytes = opts.maxBytes ?? 25 * 1024 * 1024;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  return new Promise<SafeResponse>((resolve, reject) => {
    const req = httpsRequest(url, { method: 'GET', lookup: safeLookup as any, headers: { 'User-Agent': 'SolvexoStoreMove/1.0', Accept: 'application/json', ...(opts.headers ?? {}) }, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (c: Buffer) => {
        total += c.length;
        if (total > maxBytes) { res.destroy(); reject(new SafeFetchError('too_large', 'The response was too large.')); return; }
        chunks.push(c);
      });
      res.on('error', (e) => reject(classify(e)));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode ?? 0;
        resolve({
          status,
          ok: status >= 200 && status < 300,
          headers: { get: (name: string) => { const v = res.headers[name.toLowerCase()]; return v == null ? null : Array.isArray(v) ? v.join(', ') : String(v); } },
          text: async () => body,
          json: async () => JSON.parse(body.replace(/^\uFEFF/, '')),
        });
      });
    });
    req.on('timeout', () => req.destroy(new SafeFetchError('timeout', 'The site took too long to answer.')));
    req.on('error', (e) => reject(classify(e)));
    req.end();
  });
}

function classify(e: any): SafeFetchError {
  if (e instanceof SafeFetchError) return e;
  const code = String(e?.code ?? '');
  const msg = String(e?.message ?? e);
  if (/private address/i.test(msg)) return new SafeFetchError('blocked', 'That address is private.');
  if (['ENOTFOUND', 'EAI_AGAIN', 'EAI_NODATA'].includes(code)) return new SafeFetchError('not_found', 'The site could not be found.');
  if (code === 'ETIMEDOUT' || e?.name === 'AbortError') return new SafeFetchError('timeout', 'The site took too long to answer.');
  if (TLS_CODES.test(code) || TLS_CODES.test(msg)) return new SafeFetchError('tls', 'The site’s security certificate is not valid.');
  return new SafeFetchError('unreachable', 'The site could not be reached.');
}
