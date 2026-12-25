/* eslint-disable prettier/prettier */
/**
 * One place for the rules about a seller's UNPAID transaction-fee bills (the monthly bill for sales through third-party
 * gateways). Pure data + one small query, no Nest dependencies, so the checkout code and the billing service share it.
 *
 * Policy (owner decision 2026-12-26):
 *  - reminders at 7 and 14 days after the bill was made, and a last notice at 30 days;
 *  - a bill still unpaid 30 days after it was made switches the seller's THIRD-PARTY gateways off at checkout
 *    (Solvexo Payments / Stripe Connect, COD, bank transfer and manual methods keep working: Solvexo never touches that money);
 *  - the gateways come back by themselves the moment the bill is paid (an admin marks it paid, or the card collects it).
 */
export const FEE_BILL_REMINDER_DAYS = [7, 14, 30];
/** Days after a bill was made when the seller's own gateways are switched off at checkout. */
export const FEE_BILL_GATEWAY_BLOCK_DAYS = 30;
/** Our own retries of a failed card payment (Stripe's automatic retries are separate and not counted). */
export const FEE_BILL_RETRY_LIMIT = 3;
export const FEE_BILL_RETRY_GAP_DAYS = 3;
/** Bill statuses that mean "the seller owes this and nothing has collected it yet". `failed` is NOT here: those fee rows were put back and are billed again. */
export const FEE_BILL_UNPAID_STATUSES = ['awaiting_payment', 'payment_failed'];

const DAY = 24 * 60 * 60 * 1000;

/** True when the store has a fee bill that is still unpaid FEE_BILL_GATEWAY_BLOCK_DAYS after it was made. */
export async function hasOverdueFeeBill(billModel: any, storeId: string, now: Date = new Date()): Promise<boolean> {
  if (!billModel || !storeId) return false;
  const cutoff = new Date(now.getTime() - FEE_BILL_GATEWAY_BLOCK_DAYS * DAY);
  return !!(await billModel.exists({
    storeId: String(storeId), isDelete: false, status: { $in: FEE_BILL_UNPAID_STATUSES }, createdAt: { $lt: cutoff },
  }));
}

/** Which reminder (7 / 14 / 30) a bill of this age is due for, ignoring the ones already sent. Null = nothing to send now. */
export function dueReminderDay(createdAt: Date | string, alreadySent: number[] | undefined, now: Date = new Date()): number | null {
  const age = Math.floor((now.getTime() - new Date(createdAt).getTime()) / DAY);
  const sent = alreadySent ?? [];
  const due = FEE_BILL_REMINDER_DAYS.filter((d) => age >= d && !sent.includes(d));
  return due.length ? Math.max(...due) : null;
}
