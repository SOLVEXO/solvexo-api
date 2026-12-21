import { BadRequestException } from '@nestjs/common';

/** One block of seats (e.g. "Balcony"): rows x seatsPerRow, numbered from 1. A seat id is `<section id>:<row>:<seat>`. */
export interface SeatSection { id: string; name: string; rows: number; seatsPerRow: number }

export const MAX_SEAT_SECTIONS = 20;
export const MAX_SEATS_TOTAL = 5000;
export const MAX_SEATS_PER_ORDER = 20;

export function totalSeats(sections: SeatSection[]): number {
  return sections.reduce((n, s) => n + s.rows * s.seatsPerRow, 0);
}

/** Allow-lists the seller's seat sections. Not sent = unchanged; an empty list = no seat map (open admission). */
export function normalizeSeatSections(input: any, existing?: any): SeatSection[] {
  const src = input === undefined ? existing : input;
  if (src === undefined || src === null) return [];
  if (!Array.isArray(src)) throw new BadRequestException('ticket.seatSections must be a list');
  if (src.length > MAX_SEAT_SECTIONS) throw new BadRequestException(`A seat map can have at most ${MAX_SEAT_SECTIONS} sections`);
  const seen = new Set<string>();
  const out: SeatSection[] = [];
  for (const raw of src) {
    const id = String(raw?.id ?? '').trim();
    const name = String(raw?.name ?? '').trim().slice(0, 40);
    const rows = Number(raw?.rows);
    const seatsPerRow = Number(raw?.seatsPerRow);
    if (!/^[A-Za-z0-9]{1,6}$/.test(id)) throw new BadRequestException('Each section needs a short id (letters and digits only)');
    if (seen.has(id)) throw new BadRequestException(`Section id "${id}" is used twice`);
    if (!name) throw new BadRequestException('Each section needs a name');
    if (!Number.isInteger(rows) || rows < 1 || rows > 60) throw new BadRequestException(`"${name}": rows must be a whole number from 1 to 60`);
    if (!Number.isInteger(seatsPerRow) || seatsPerRow < 1 || seatsPerRow > 60) throw new BadRequestException(`"${name}": seats per row must be a whole number from 1 to 60`);
    seen.add(id);
    out.push({ id, name, rows, seatsPerRow });
  }
  if (totalSeats(out) > MAX_SEATS_TOTAL) throw new BadRequestException(`A seat map can have at most ${MAX_SEATS_TOTAL} seats`);
  return out;
}

/** "Balcony · Row 3 · Seat 12" for a valid seat id of this map, else null (unknown section / out of range). */
export function seatLabel(sections: SeatSection[], seatId: string): string | null {
  const m = /^([A-Za-z0-9]{1,6}):(\d{1,2}):(\d{1,2})$/.exec(String(seatId));
  if (!m) return null;
  const s = sections.find((x) => x.id === m[1]);
  const row = Number(m[2]);
  const seat = Number(m[3]);
  if (!s || row < 1 || row > s.rows || seat < 1 || seat > s.seatsPerRow) return null;
  return `${s.name} · Row ${row} · Seat ${seat}`;
}
