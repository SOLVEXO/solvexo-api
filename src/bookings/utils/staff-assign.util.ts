/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';

/** A fixed video-call link: only a plain https address, nothing with a password in it. Empty clears it. */
export function cleanMeetingUrl(raw: unknown): string | null {
  const v = String(raw ?? '').trim();
  if (!v) return null;
  if (v.length > 500) throw new BadRequestException('The video link is too long.');
  let u: URL;
  try { u = new URL(v); } catch { throw new BadRequestException('The video link must be a web address (https://...).'); }
  if (u.protocol !== 'https:' || u.username || u.password) throw new BadRequestException('The video link must start with https:// and have no password in it.');
  return u.toString();
}

interface BusyRow { providerId?: string | null; providerIds?: string[] | null; createdAt?: Date | string }

/**
 * Round robin: of the people who are free, the one with the fewest upcoming bookings gets the next one. When two have the same number,
 * the one who was given a booking longest ago goes first. The first id wins any remaining tie, so the result is always the same.
 */
export function pickLeastBusy(ids: string[], rows: BusyRow[]): string {
  const count = new Map<string, number>(ids.map((id) => [id, 0]));
  const last = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const r of rows) {
    const who = new Set([String(r.providerId ?? ''), ...(r.providerIds ?? []).map(String)]);
    const at = r.createdAt ? new Date(r.createdAt).getTime() : 0;
    for (const id of ids) if (who.has(id)) { count.set(id, (count.get(id) ?? 0) + 1); last.set(id, Math.max(last.get(id) ?? 0, at)); }
  }
  return [...ids].sort((a, b) => (count.get(a)! - count.get(b)!) || (last.get(a)! - last.get(b)!))[0];
}
