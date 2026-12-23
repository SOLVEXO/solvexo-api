/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'crypto';

/** A kind of room a traveller can book (Single, Double, Triple...). `extra` is added to the booking once for each such room (a single-room supplement). */
export interface RoomType { id: string; name: string; capacity: number; extra: number }
/** What a booking stored for each room type it took. */
export interface BookingRoomLine { roomTypeId: string; name: string; capacity: number; extra: number; qty: number }

export const MAX_ROOM_TYPES = 6;
export const MAX_ROOMS = 20;
const newId = () => randomBytes(5).toString('hex');
const clip = (v: unknown, n: number) => String(v ?? '').trim().slice(0, n);
const round2 = (n: number) => Math.round(n * 100) / 100;

export function sanitizeRoomTypes(raw: unknown): RoomType[] {
  if (!Array.isArray(raw)) return [];
  const out: RoomType[] = [];
  const names = new Set<string>();
  for (const r of raw.slice(0, MAX_ROOM_TYPES)) {
    const name = clip(r?.name, 40);
    if (!name) continue;
    if (names.has(name.toLowerCase())) throw new BadRequestException(`Two room types are called "${name}". Give each one its own name.`);
    names.add(name.toLowerCase());
    const capacity = Math.floor(Number(r?.capacity));
    if (!Number.isFinite(capacity) || capacity < 1 || capacity > 8) throw new BadRequestException(`"${name}": a room holds 1 to 8 people.`);
    const extra = Number(r?.extra) || 0;
    if (extra < 0 || extra > 1_000_000) throw new BadRequestException(`"${name}": the extra charge must be 0 or more.`);
    out.push({ id: /^[a-f0-9]{6,12}$/.test(String(r?.id ?? '')) ? String(r.id) : newId(), name, capacity, extra: round2(extra) });
  }
  return out;
}

/**
 * Checks the rooms a customer picked for `party` people and returns the lines and the extra to add to the price.
 * A service without room types ignores rooms. With room types the customer must pick rooms that hold everyone and no room may stand empty.
 */
export function roomsFor(types: RoomType[] | undefined | null, given: unknown, party: number): { lines: BookingRoomLine[]; extra: number } {
  if (!types?.length) return { lines: [], extra: 0 };
  const picked = new Map<string, number>();
  for (const g of Array.isArray(given) ? given : []) {
    const id = String(g?.id ?? '');
    const qty = Math.floor(Number(g?.qty));
    if (!id || !Number.isFinite(qty) || qty < 0) continue;
    picked.set(id, (picked.get(id) ?? 0) + qty);
  }
  for (const id of picked.keys()) if (!types.some((t) => t.id === id)) throw new BadRequestException('One of the room types is not available any more. Please reload and try again.');
  const lines: BookingRoomLine[] = [];
  let beds = 0; let rooms = 0; let extra = 0;
  for (const t of types) {
    const qty = picked.get(t.id) ?? 0;
    if (qty <= 0) continue;
    lines.push({ roomTypeId: t.id, name: t.name, capacity: t.capacity, extra: t.extra, qty });
    beds += t.capacity * qty; rooms += qty; extra += t.extra * qty;
  }
  if (rooms === 0) throw new BadRequestException('Please choose a room.');
  if (rooms > MAX_ROOMS) throw new BadRequestException(`At most ${MAX_ROOMS} rooms in one booking.`);
  if (beds < party) throw new BadRequestException(`The rooms you chose hold ${beds} people but there are ${party} travellers. Add a room.`);
  if (rooms > party) throw new BadRequestException('You chose more rooms than travellers. Remove a room.');
  return { lines, extra: round2(extra) };
}
