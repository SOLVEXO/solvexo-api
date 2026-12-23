/* eslint-disable prettier/prettier */

/**
 * Pure helpers for the advance / balance payments a customer makes to the seller by transfer (no card, no platform money).
 * Nothing here touches the database.
 */
export type PaymentKind = 'advance' | 'balance' | 'share';
export type PaymentStatus = 'awaiting' | 'submitted' | 'paid' | 'rejected' | 'void';

export const DEFAULT_HOLD_HOURS = 24;
export const MIN_HOLD_HOURS = 1;
export const MAX_HOLD_HOURS = 168;
export const MAX_PROOF_SUBMISSIONS = 5;
export const MAX_PAYMENT_REQUESTS = 6;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const round2 = (n: number) => Math.round(n * 100) / 100;

/** An advance is taken only for a service paid at the appointment that has a deposit set, costs something and is not a package session. */
export function usesAdvance(service: { paymentMode?: string; depositPercent?: number } | null | undefined, price: number, isPackage = false): boolean {
  if (!service || isPackage) return false;
  return service.paymentMode === 'pay_later' && Number(service.depositPercent) > 0 && Number(price) > 0;
}

/** The advance in money: `percent` % of the price (percent held to 0-90), rounded to cents. */
export function advanceAmount(price: number, percent: number): number {
  const pct = Math.min(90, Math.max(0, Number(percent) || 0));
  return round2((Math.max(0, Number(price) || 0) * pct) / 100);
}

/** When the seats stop being held. Hours are held to 1-168; a missing value means the default (24). */
export function holdExpiryFrom(now: Date, hours: unknown): Date {
  const h = Number(hours);
  const clamped = Number.isFinite(h) && h > 0 ? Math.min(MAX_HOLD_HOURS, Math.max(MIN_HOLD_HOURS, h)) : DEFAULT_HOLD_HOURS;
  return new Date(now.getTime() + clamped * HOUR);
}

/** The moment the balance is due: `daysBefore` whole days before the booking starts. 0 or less = at the appointment = null. */
export function balanceDueInstant(startsAt: Date, daysBefore: unknown): Date | null {
  const d = Math.floor(Number(daysBefore) || 0);
  if (d <= 0) return null;
  return new Date(startsAt.getTime() - Math.min(60, d) * DAY);
}

export interface PaymentRequestInput {
  kind: PaymentKind;
  amount: number;
  dueAt: Date | null;
  instructions: { label: string; details: string }[];
  now?: Date;
  by?: string;
}

/** A new, empty request (no `_id`: the database assigns it). */
export function buildPaymentRequest(input: PaymentRequestInput) {
  const now = input.now ?? new Date();
  return {
    kind: input.kind,
    amount: round2(Math.max(0, input.amount)),
    dueAt: input.dueAt,
    status: 'awaiting' as PaymentStatus,
    instructions: input.instructions,
    proof: null,
    reference: null,
    senderName: null,
    submissionCount: 0,
    rejectionReason: null,
    paidAt: null,
    paidVia: null,
    remindedAt: null,
    finalRemindedAt: null,
    audit: [{ at: now, action: 'created', by: input.by ?? 'system', note: '' }],
  };
}

/** What a customer may see of their payment requests: never the receipt file's storage id, the audit trail or reminder stamps. */
export function publicPayments(payments: any[] | null | undefined) {
  return (payments ?? []).map((p: any) => ({
    id: String(p._id),
    kind: p.kind,
    amount: p.amount,
    dueAt: p.dueAt ?? null,
    status: p.status,
    instructions: p.instructions ?? [],
    reference: p.reference ?? null,
    senderName: p.senderName ?? null,
    submissionsLeft: Math.max(0, MAX_PROOF_SUBMISSIONS - (p.submissionCount ?? 0)),
    rejectionReason: p.status === 'rejected' ? (p.rejectionReason ?? null) : null,
    hasProof: !!p.proof,
    paidAt: p.paidAt ?? null,
    ...(p.kind === 'share' ? { payerName: p.payerName ?? null, shareToken: p.shareToken ?? null } : {}),
  }));
}

/** A receipt can be sent while the request is open and fewer than 5 have been sent. */
export function canSubmitProof(p: { status: string; submissionCount?: number }): { ok: boolean; reason?: string } {
  if (p.status === 'submitted') return { ok: false, reason: 'Your receipt is already being reviewed.' };
  if (p.status !== 'awaiting' && p.status !== 'rejected') return { ok: false, reason: 'This payment is closed.' };
  if ((p.submissionCount ?? 0) >= MAX_PROOF_SUBMISSIONS) return { ok: false, reason: 'Too many attempts. Please contact the store.' };
  return { ok: true };
}

/** The seller may approve a request that is still open (with a receipt, or without one when the money arrived another way). */
export function canApprove(p: { status: string }): boolean {
  return p.status === 'awaiting' || p.status === 'submitted' || p.status === 'rejected';
}

/** The seller may reject only a request the customer sent a receipt for. */
export function canReject(p: { status: string }): boolean {
  return p.status === 'submitted';
}

/**
 * The totals after `paid` more money arrived: what was paid so far and what is still to collect. The balance is always
 * `price - amountPaid` (never negative), so a rounding drift can not build up over several payments.
 */
export function settleTotals(price: number, amountPaid: number, paid: number): { amountPaid: number; balanceDue: number } {
  const nextPaid = round2(Math.max(0, Number(amountPaid) || 0) + Math.max(0, Number(paid) || 0));
  return { amountPaid: nextPaid, balanceDue: round2(Math.max(0, (Number(price) || 0) - nextPaid)) };
}

/** Which reminder is due for a balance: the first one 3 days before it is due, the last one on the due day. Never repeats a stamped one. */
export function balanceReminderDue(
  p: { status: string; dueAt: Date | null; remindedAt?: Date | null; finalRemindedAt?: Date | null },
  now: Date,
): 'first' | 'final' | null {
  if (p.status !== 'awaiting' && p.status !== 'rejected') return null;
  if (!p.dueAt) return null;
  const left = p.dueAt.getTime() - now.getTime();
  if (left <= 0) return p.finalRemindedAt ? null : 'final';
  if (left <= 24 * HOUR) return p.finalRemindedAt ? null : 'final';
  if (left <= 3 * DAY) return p.remindedAt ? null : 'first';
  return null;
}

/** True when a request is open and past its due date (for the seller's "balance overdue" list). */
export function isOverdue(p: { status: string; dueAt: Date | null }, now: Date): boolean {
  return (p.status === 'awaiting' || p.status === 'rejected' || p.status === 'submitted') && !!p.dueAt && p.dueAt.getTime() < now.getTime();
}

/** What the SELLER sees of each request: the customer view plus who paid how, the number of receipts and the audit trail. Never the file id. */
export function sellerPayments(payments: any[] | undefined | null) {
  return (payments ?? []).map((p: any) => ({
    id: String(p._id),
    kind: p.kind,
    amount: p.amount,
    dueAt: p.dueAt ?? null,
    status: p.status,
    reference: p.reference ?? null,
    senderName: p.senderName ?? null,
    payerName: p.kind === 'share' ? p.payerName ?? null : undefined,
    submissionCount: p.submissionCount ?? 0,
    rejectionReason: p.rejectionReason ?? null,
    hasProof: !!p.proof,
    proofIsImage: String(p.proof?.mimeType ?? '').startsWith('image/'),
    paidAt: p.paidAt ?? null,
    paidVia: p.paidVia ?? null,
    audit: (p.audit ?? []).slice(-10).map((a: any) => ({ at: a.at, action: a.action, by: a.by === 'manage-link' ? 'customer' : a.by === 'system' ? 'system' : 'user', note: a.note })),
  }));
}
