import { randomInt } from 'crypto';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I: a person at the door types it by hand

/** The code a customer shows (or reads out) at the door: BK-XXXX-XXXX. */
export const generateCheckInCode = (): string => {
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `BK-${s.slice(0, 4)}-${s.slice(4)}`;
};

/** Staff may type it with spaces, dashes, any case or scan it: everything is brought back to BK-XXXX-XXXX. */
export const normalizeCheckInCode = (raw: unknown): string => {
  const flat = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40);
  return /^BK[A-Z0-9]{8}$/.test(flat) ? `BK-${flat.slice(2, 6)}-${flat.slice(6)}` : flat;
};

export type CheckInOutcome = 'ok' | 'already_used' | 'void' | 'not_found';

/** Only a confirmed (or already completed) appointment may be admitted; everything else is refused with a reason the door staff understand. */
export const checkInStatusAllowed = (status: string): boolean => status === 'confirmed' || status === 'completed';
