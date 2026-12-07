import { BadRequestException } from '@nestjs/common';
import { lookup } from 'dns/promises';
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

/** Downloads a public https file with a size cap, a timeout and manual (re-checked) redirects. */
export async function fetchRemoteFile(rawUrl: string, maxBytes = MAX_REMOTE_FILE_BYTES): Promise<{ buffer: Buffer; name: string; mimeType: string }> {
  let url = await assertPublicHttpsUrl(rawUrl);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    for (let hop = 0; ; hop++) {
      const res = await fetch(url, { redirect: 'manual', signal: ctl.signal, headers: { 'User-Agent': 'SolvexoImport/1.0' } });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        if (hop >= MAX_REDIRECTS) throw new BadRequestException('Too many redirects');
        url = await assertPublicHttpsUrl(new URL(res.headers.get('location') as string, url).toString());
        continue;
      }
      if (!res.ok || !res.body) throw new BadRequestException(`The link could not be downloaded (HTTP ${res.status})`);
      const declared = Number(res.headers.get('content-length') ?? 0);
      if (declared > maxBytes) throw new BadRequestException(`The file is larger than ${Math.round(maxBytes / 1048576)} MB — upload it from the product form instead`);
      const chunks: Buffer[] = [];
      let total = 0;
      const reader = (res.body as any).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) { try { await reader.cancel(); } catch { /* ignore */ } throw new BadRequestException(`The file is larger than ${Math.round(maxBytes / 1048576)} MB — upload it from the product form instead`); }
        chunks.push(Buffer.from(value));
      }
      const name = fileNameFrom(url, res.headers.get('content-disposition'));
      return { buffer: Buffer.concat(chunks), name, mimeType: (res.headers.get('content-type') ?? '').split(';')[0].trim() };
    }
  } catch (e: any) {
    if (e instanceof BadRequestException) throw e;
    throw new BadRequestException(e?.name === 'AbortError' ? 'The download took too long' : 'The link could not be downloaded');
  } finally {
    clearTimeout(timer);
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
