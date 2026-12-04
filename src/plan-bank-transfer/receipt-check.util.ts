/* eslint-disable prettier/prettier */
/**
 * Checks a seller's bank-transfer receipt against the invoice it pays (pure, no I/O). Solvexo cannot see the bank account,
 * so these checks decide only whether to OPEN the plan for the provisional days at once; finance confirms every payment
 * against the bank statement afterwards.
 */

/** What was read off the receipt (by the AI reader, or typed by the seller when the reader could not). */
export interface ReceiptReading {
  amountPKR: number | null;
  transactionId: string | null;
  paidAt: string | null; // ISO date or date-time
  toAccountHint: string | null; // last digits / account title / bank shown as the receiver
  reference: string | null; // the note the seller typed
}

export interface ReceiptExpectation {
  amountPKR: number;
  reference: string; // e.g. SVX-4821
  accountTitle: string;
  accountLast4: string; // last 4 digits of the account / IBAN
  createdAt: Date; // when the payment request was made
  now: Date;
}

export type CheckCode = 'amount' | 'date' | 'account' | 'transaction-id' | 'duplicate' | 'reference' | 'unreadable';
export interface ReceiptCheck { ok: boolean; problems: { code: CheckCode; message: string; blocking: boolean }[] }

/** Normalises a transaction id for duplicate checks: upper case, letters and digits only. */
export const normTxn = (s: string | null | undefined) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

const digits = (s: string | null | undefined) => String(s ?? '').replace(/\D/g, '');

/**
 * Blocking problems stop the instant access (the seller fixes and re-uploads, or finance decides); non-blocking ones are
 * shown to finance only. A reused transaction id always blocks.
 */
export function checkReceipt(r: ReceiptReading, e: ReceiptExpectation, opts: { duplicate: boolean; readByAi: boolean }): ReceiptCheck {
  const problems: ReceiptCheck['problems'] = [];
  const add = (code: CheckCode, message: string, blocking: boolean) => problems.push({ code, message, blocking });

  if (opts.duplicate) add('duplicate', 'This transaction ID was already used for another payment.', true);
  if (!normTxn(r.transactionId) || normTxn(r.transactionId).length < 6) add('transaction-id', 'The transaction ID is missing or too short.', true);

  if (r.amountPKR == null || !Number.isFinite(r.amountPKR)) add('amount', 'The amount could not be read.', true);
  else if (r.amountPKR + 0.5 < e.amountPKR) add('amount', `The receipt shows PKR ${fmt(r.amountPKR)}, less than the PKR ${fmt(e.amountPKR)} due.`, true);
  else if (r.amountPKR > e.amountPKR + 0.5) add('amount', `The receipt shows PKR ${fmt(r.amountPKR)}, more than the PKR ${fmt(e.amountPKR)} due.`, false);

  if (!r.paidAt || Number.isNaN(Date.parse(r.paidAt))) add('date', 'The transfer date could not be read.', opts.readByAi);
  else {
    const t = Date.parse(r.paidAt);
    // A day of slack either side: receipts show local dates, the request time is UTC.
    if (t < e.createdAt.getTime() - 86_400_000) add('date', 'The transfer is older than this payment request.', true);
    if (t > e.now.getTime() + 86_400_000) add('date', 'The transfer date is in the future.', true);
  }

  const hint = String(r.toAccountHint ?? '').toLowerCase();
  const titleWords = e.accountTitle.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  const accountMatches = (!!e.accountLast4 && digits(hint).endsWith(e.accountLast4)) || titleWords.some((w) => hint.includes(w));
  if (!hint) add('account', 'The receiving account could not be read.', false);
  else if (!accountMatches) add('account', 'The receipt does not show Solvexo’s account as the receiver.', true);

  if (r.reference && !String(r.reference).toUpperCase().includes(e.reference.toUpperCase())) add('reference', `The transfer note does not show the payment reference ${e.reference}.`, false);
  else if (!r.reference) add('reference', `The payment reference ${e.reference} was not found on the receipt.`, false);

  return { ok: !problems.some((p) => p.blocking), problems };
}

const fmt = (n: number) => n.toLocaleString('en-PK', { maximumFractionDigits: 2 });

/** A short reference the seller types in the transfer note: SVX- and four digits that are not easily confused. */
export function paymentReference(random: () => number = Math.random) {
  return `SVX-${String(1000 + Math.floor(random() * 9000))}`;
}
