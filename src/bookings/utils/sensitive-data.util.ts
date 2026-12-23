/* eslint-disable prettier/prettier */

/**
 * ID numbers (CNIC, passport) a seller asks for with a "private" question. They are kept only as long as the trip needs them:
 * hidden from anyone without full access, and erased a few days after the booking ends.
 */
export const DEFAULT_SENSITIVE_RETENTION_DAYS = 30;
export const MIN_SENSITIVE_RETENTION_DAYS = 1;
export const MAX_SENSITIVE_RETENTION_DAYS = 365;
export const HIDDEN_TEXT = '•••• (private)';
const DAY = 86_400_000;

type Ans = { questionId: string; label: string; answer: string; sensitive?: boolean; erased?: boolean; [k: string]: unknown };
type Person = { answers?: Ans[] };

export function clampRetentionDays(v: unknown): number {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return DEFAULT_SENSITIVE_RETENTION_DAYS;
  return Math.min(MAX_SENSITIVE_RETENTION_DAYS, Math.max(MIN_SENSITIVE_RETENTION_DAYS, n));
}

export function hasSensitiveAnswers(answers: Ans[] | undefined | null, people: Person[] | undefined | null): boolean {
  if ((answers ?? []).some((a) => a?.sensitive)) return true;
  return (people ?? []).some((p) => (p?.answers ?? []).some((a) => a?.sensitive));
}

const mapAnswers = (list: Ans[] | undefined | null, fn: (a: Ans) => Ans): Ans[] => (Array.isArray(list) ? list.map((a) => (a?.sensitive ? fn(a) : a)) : []);

/** The booking as someone without full access sees it: every private answer shows only that it exists. */
export function maskSensitive<T extends { answers?: any; people?: any }>(booking: T): T {
  const hide = (a: Ans): Ans => ({ ...a, answer: a.erased ? '(deleted)' : HIDDEN_TEXT });
  const out: any = { ...booking };
  if (Array.isArray(out.answers)) out.answers = mapAnswers(out.answers, hide);
  if (Array.isArray(out.people)) out.people = out.people.map((p: Person) => ({ ...p, answers: mapAnswers(p?.answers, hide) }));
  return out;
}

/** The same booking with the private answers emptied (kept as a row so the seller still sees the question was asked). */
export function eraseSensitive(booking: { answers?: any; people?: any }): { answers: Ans[]; people: Person[] } {
  const wipe = (a: Ans): Ans => ({ ...a, answer: '', erased: true });
  return {
    answers: mapAnswers(booking.answers, wipe),
    people: (Array.isArray(booking.people) ? booking.people : []).map((p: Person) => ({ ...p, answers: mapAnswers(p?.answers, wipe) })),
  };
}

/** True when the private answers of a booking that ended at `endsAt` are due to go. */
export function sensitiveDue(endsAt: Date, retentionDays: number, now: Date): boolean {
  return endsAt.getTime() + clampRetentionDays(retentionDays) * DAY <= now.getTime();
}

/** Staff may see private answers only with full booking access: the owner, or a login that can manage bookings. */
export function canSeeSensitive(user: { role?: string; permissions?: string[] } | null | undefined): boolean {
  if (!user) return false;
  if (user.role === 'seller' || user.role === 'admin') return true;
  return Array.isArray(user.permissions) && user.permissions.includes('bookings.manage');
}
