import { BadRequestException } from '@nestjs/common';
import { lookup } from 'dns/promises';
import { lookup as dnsLookup } from 'dns';
import { request as httpsRequest } from 'https';
import type { IncomingMessage } from 'http';
import { isIP } from 'net';
import { isPrivateIp } from '../notifications/smtp-host-guard.util';
import { assertAllowedDigitalFile } from './digital-input.util';
import { assertFileSignature } from '../upload/upload-file-validation';

/** Bulk import downloads each file into memory, so it is capped lower than the form's direct upload. */
export const MAX_REMOTE_FILE_BYTES = 100 * 1024 * 1024;
const TIMEOUT_MS = 90_000;
const MAX_REDIRECTS = 3;

/** https only, no credentials, and the host must resolve to PUBLIC addresses only (no localhost / private network / cloud metadata). */
export async function assertPublicHttpsUrl(raw: string): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new BadRequestException('Not a valid link'); }
  if (u.protocol !== 'https:') throw new BadRequestException('File links must start with https://');
  if (u.username || u.password) throw new BadRequestException('File links must not contain a username or password');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new BadRequestException('This link points to a private address');
    return u;
  }
  let addrs: { address: string }[];
  try { addrs = await lookup(host, { all: true }); } catch { throw new BadRequestException(`Could not find the host ${host}`); }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new BadRequestException('This link points to a private address');
  return u;
}

function fileNameFrom(u: URL, disposition: string | null): string {
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition ?? '');
  let name = m ? decodeURIComponent(m[1]) : decodeURIComponent(u.pathname.split('/').pop() || '');
  name = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 200);
  return name;
}

/** DNS lookup used for the real connection: the address that is checked is the address that is connected to (no DNS-rebinding gap). */
export function safeLookup(hostname: string, options: any, cb: (...args: any[]) => void) {
  dnsLookup(hostname, { all: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length || addrs.some((x) => isPrivateIp(x.address))) return cb(new Error('This link points to a private address'));
    if (options && options.all) return cb(null, addrs);
    return cb(null, addrs[0].address, addrs[0].family);
  });
}

function httpsGet(url: URL, timeoutMs: number): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, { method: 'GET', lookup: safeLookup as any, headers: { 'User-Agent': 'SolvexoImport/1.0' }, timeout: timeoutMs }, resolve);
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { name: 'AbortError' })));
    req.on('error', reject);
    req.end();
  });
}

/** Downloads a public https file with a size cap, a timeout and manual (re-checked) redirects. */
export async function fetchRemoteFile(rawUrl: string, maxBytes = MAX_REMOTE_FILE_BYTES): Promise<{ buffer: Buffer; name: string; mimeType: string }> {
  let url = await assertPublicHttpsUrl(rawUrl);
  const tooBig = () => new BadRequestException(`The file is larger than ${Math.round(maxBytes / 1048576)} MB — upload it from the product form instead`);
  try {
    for (let hop = 0; ; hop++) {
      const res = await httpsGet(url, TIMEOUT_MS);
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (status >= 300 && status < 400 && location) {
        res.resume();
        if (hop >= MAX_REDIRECTS) throw new BadRequestException('Too many redirects');
        url = await assertPublicHttpsUrl(new URL(location, url).toString());
        continue;
      }
      if (status < 200 || status >= 300) { res.resume(); throw new BadRequestException(`The link could not be downloaded (HTTP ${status})`); }
      if (Number(res.headers['content-length'] ?? 0) > maxBytes) { res.destroy(); throw tooBig(); }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of res) {
        total += (chunk as Buffer).length;
        if (total > maxBytes) { res.destroy(); throw tooBig(); }
        chunks.push(chunk as Buffer);
      }
      const name = fileNameFrom(url, (res.headers['content-disposition'] as string) ?? null);
      return { buffer: Buffer.concat(chunks), name, mimeType: String(res.headers['content-type'] ?? '').split(';')[0].trim() };
    }
  } catch (e: any) {
    if (e instanceof BadRequestException) throw e;
    if (/private address/.test(String(e?.message))) throw new BadRequestException('This link points to a private address');
    throw new BadRequestException(e?.name === 'AbortError' ? 'The download took too long' : 'The link could not be downloaded');
  }
}

export interface IngestedFile { url: string; name: string; size: number; mimeType: string }

/** Downloads a public link and stores it in the PRIVATE digital-products folder, with the same checks as a form upload. */
export async function ingestPrivateFile(
  upload: { uploadPrivateFile: (file: any, folder?: string) => Promise<{ publicId: string; fileName: string; fileSize: number; mimeType: string }> },
  rawUrl: string,
): Promise<IngestedFile> {
  const f = await fetchRemoteFile(rawUrl);
  if (!f.name || !/\.[A-Za-z0-9]{2,5}$/.test(f.name)) throw new BadRequestException('The link must end with a file name such as .pdf or .zip');
  assertAllowedDigitalFile(f.name, f.buffer.length);
  const file = { originalname: f.name, buffer: f.buffer, mimetype: f.mimeType, size: f.buffer.length };
  assertFileSignature(file);
  const r = await upload.uploadPrivateFile(file);
  return { url: r.publicId, name: r.fileName, size: r.fileSize, mimeType: r.mimeType };
}
