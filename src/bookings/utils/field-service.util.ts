/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'crypto';

/** A place the team travels to. `places` are cities, neighbourhoods or postcodes; `travelFee` is added to the booking for that area. */
export interface ServiceArea { id: string; name: string; places: string[]; travelFee: number }
export const MAX_SERVICE_AREAS = 20;
const newId = () => randomBytes(5).toString('hex');
const clip = (v: unknown, n: number) => String(v ?? '').trim().slice(0, n);
const round2 = (n: number) => Math.round(n * 100) / 100;
const norm = (v: string) => v.toLowerCase().replace(/\s+/g, ' ').trim();

export function normalizeServiceAreas(raw: unknown): ServiceArea[] {
  if (!Array.isArray(raw)) return [];
  const out: ServiceArea[] = [];
  const names = new Set<string>();
  for (const a of raw.slice(0, MAX_SERVICE_AREAS)) {
    const name = clip(a?.name, 60);
    if (!name) continue;
    if (names.has(norm(name))) throw new BadRequestException(`Two areas are called "${name}". Give each one its own name.`);
    names.add(norm(name));
    const placesRaw = Array.isArray(a?.places) ? a.places : String(a?.places ?? '').split(',');
    const places = [...new Set(placesRaw.map((p: unknown) => clip(p, 60)).filter(Boolean))].slice(0, 40) as string[];
    if (!places.length) throw new BadRequestException(`"${name}": list at least one city, area or postcode.`);
    const fee = Number(a?.travelFee) || 0;
    if (fee < 0 || fee > 1_000_000) throw new BadRequestException(`"${name}": the travel fee must be 0 or more.`);
    out.push({ id: /^[a-f0-9]{6,12}$/.test(String(a?.id ?? '')) ? String(a.id) : newId(), name, places, travelFee: round2(fee) });
  }
  return out;
}

/** The area an address falls in: the city equals a place, or the street line mentions one. Null = the team does not go there. */
export function matchServiceArea(areas: ServiceArea[] | undefined | null, address: { addressLine1?: string; city?: string } | null | undefined): ServiceArea | null {
  if (!areas?.length || !address) return null;
  const city = norm(String(address.city ?? ''));
  const line = norm(String(address.addressLine1 ?? ''));
  for (const area of areas) {
    for (const p of area.places) {
      const place = norm(p);
      if (place && (city === place || (place.length >= 3 && line.includes(place)))) return area;
    }
  }
  return null;
}

/** The end of the arrival window ("between 10:00 and 12:00"). 0 or less = an exact time, no window. */
export function arrivalWindowEnd(startTime: string, minutes: number): string | null {
  const m = Math.min(480, Math.max(0, Math.floor(Number(minutes) || 0)));
  if (!m || !/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)) return null;
  const total = Math.min(23 * 60 + 59, Number(startTime.slice(0, 2)) * 60 + Number(startTime.slice(3)) + m);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export const JOB_STATUSES = ['scheduled', 'on_the_way', 'arrived', 'in_progress', 'done'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** A job only moves forward (a technician may skip a step, never go back). */
export function canMoveJob(from: string | null | undefined, to: string): boolean {
  const a = JOB_STATUSES.indexOf((from || 'scheduled') as JobStatus);
  const b = JOB_STATUSES.indexOf(to as JobStatus);
  return b > a && b > 0;
}

export const MAX_JOB_PHOTOS = 12;
export const JOB_PHOTO_KINDS = ['before', 'after', 'other'] as const;
