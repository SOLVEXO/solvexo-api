import { TransactionFeeBillingService } from './transaction-fee-billing.service';
import { FakeModel } from '../digital-access/testing/fake-db.kit-spec';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { FEE_BILL_RETRY_LIMIT } from './fee-bill-standing.util';

/**
 * Daily care of unpaid transaction-fee bills (owner decision 2026-12-26): our own card retries (3, 3 days apart, then the bill
 * becomes a manual one) and the 7 / 14 / 30 day reminders.
 */

const DAY = 86_400_000;
const NOW = new Date('2026-12-26T09:20:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

function setup(opts: { bill?: Record<string, any>; invoiceStatus?: string; payFails?: boolean; voidFails?: boolean; noStripe?: boolean } = {}) {
  const bills = new FakeModel({ isDelete: false });
  bills.rows.push({
    _id: 'b1', storeId: 's1', sellerId: 'sel1', periodKey: '2026-11', amountUSD: 20, taxAmountUSD: 0,
    status: 'payment_failed', collectionMode: 'stripe', stripeInvoiceId: 'in_1', retryCount: 0, lastRetryAt: null,
    remindersSent: [], createdAt: ago(5), isDelete: false, ...(opts.bill ?? {}),
  });
  const calls: string[] = [];
  const stripe: any = {
    invoices: {
      retrieve: async () => { calls.push('retrieve'); return { id: 'in_1', status: opts.invoiceStatus ?? 'open' }; },
      pay: async () => { calls.push('pay'); if (opts.payFails) throw new Error('card declined'); return { id: 'in_1', status: 'paid' }; },
      voidInvoice: async () => { calls.push('void'); if (opts.voidFails) throw new Error('cannot void'); return { id: 'in_1', status: 'void' }; },
    },
  };
  const notes: any[] = [];
  const logs: any[] = [];
  const notifications: any = { notify: async (n: any) => { notes.push(n); }, notifyAdmins: async () => undefined };
  const db: any = { repositories: { transactionFeeBillModel: bills } };
  const svc = new TransactionFeeBillingService(
    db, { stripeClient: opts.noStripe ? undefined : stripe } as any, { convert: async (a: number) => a } as any,
    { log: (l: any) => logs.push(l) } as any, undefined, notifications,
  );
  return { svc, bills, calls, notes, logs, bill: () => bills.rows[0] };
}

describe('retryFailedBills', () => {
  it('charges the same Stripe invoice again and marks the bill paid when it goes through', async () => {
    const k = setup();
    const r = await k.svc.retryFailedBills(NOW);
    expect(r.checked).toBe(1);
    expect(r.paid).toBe(1);
    expect(k.calls).toEqual(['retrieve', 'pay']);
    expect(k.bill().status).toBe('paid');
    expect(k.bill().retryCount).toBe(1);
    expect(k.bill().paidAt).toBeTruthy();
  });

  it('only notes the new attempt when the card fails again (no void yet)', async () => {
    const k = setup({ payFails: true });
    const r = await k.svc.retryFailedBills(NOW);
    expect(r.failed).toBe(1);
    expect(r.movedToManual).toBe(0);
    expect(k.bill().status).toBe('payment_failed');
    expect(k.bill().retryCount).toBe(1);
    expect(k.bill().failureReason).toBe('card declined');
    expect(k.calls.includes('void')).toBe(false);
  });

  it('does not charge an invoice Stripe already shows as paid; it just records it', async () => {
    const k = setup({ invoiceStatus: 'paid' });
    await k.svc.retryFailedBills(NOW);
    expect(k.calls.includes('pay')).toBe(false);
    expect(k.bill().status).toBe('paid');
  });

  it('leaves a bill alone until 3 days after its last attempt', async () => {
    const k = setup({ bill: { retryCount: 1, lastRetryAt: ago(1) } });
    const r = await k.svc.retryFailedBills(NOW);
    expect(r.checked).toBe(0);
    expect(k.calls.length).toBe(0);
  });

  it('retries again once the gap has passed', async () => {
    const k = setup({ bill: { retryCount: 1, lastRetryAt: ago(4) } });
    const r = await k.svc.retryFailedBills(NOW);
    expect(r.checked).toBe(1);
    expect(k.bill().retryCount).toBe(2);
  });

  it('after the last failed retry the Stripe invoice is voided and the bill waits for a payment (manual)', async () => {
    const k = setup({ payFails: true, bill: { retryCount: FEE_BILL_RETRY_LIMIT - 1, lastRetryAt: ago(4) } });
    const r = await k.svc.retryFailedBills(NOW);
    expect(r.movedToManual).toBe(1);
    expect(k.calls).toContain('void');
    expect(k.bill().status).toBe('awaiting_payment');
    expect(k.bill().collectionMode).toBe('manual');
    expect(k.bill().dueAt > NOW).toBe(true);
    expect(k.notes.length).toBe(1);
    expect(k.notes[0].type).toBe(NOTIFICATION_TYPES.TRANSACTION_FEE_DUE);
    expect(k.notes[0].recipientRole).toBe('seller');
    expect(k.notes[0].body).toContain('bank transfer');
  });

  it('never retries once the retry limit is used up', async () => {
    const k = setup({ bill: { retryCount: FEE_BILL_RETRY_LIMIT } });
    const r = await k.svc.retryFailedBills(NOW);
    expect(r.checked).toBe(0);
  });

  it('if the invoice cannot be voided and is not paid, the bill is left as payment_failed (never converted while the card could still be charged)', async () => {
    const k = setup({ payFails: true, voidFails: true, bill: { retryCount: FEE_BILL_RETRY_LIMIT - 1, lastRetryAt: ago(4) } });
    const r = await k.svc.retryFailedBills(NOW);
    expect(r.movedToManual).toBe(0);
    expect(k.bill().status).toBe('payment_failed');
    expect(k.bill().collectionMode).toBe('stripe');
  });

  it('if voiding fails because the invoice was paid in the meantime, the bill is marked paid', async () => {
    let retrieves = 0;
    const k = setup({ payFails: true, voidFails: true, bill: { retryCount: FEE_BILL_RETRY_LIMIT - 1, lastRetryAt: ago(4) } });
    // first look: open (so pay is attempted), the look after the failed void: paid
    const stripe: any = (k.svc as any).gateway.stripeClient;
    stripe.invoices.retrieve = async () => { retrieves++; return { id: 'in_1', status: retrieves === 1 ? 'open' : 'paid' }; };
    const r = await k.svc.retryFailedBills(NOW);
    expect(r.paid).toBe(1);
    expect(k.bill().status).toBe('paid');
  });

  it('only touches card bills: a manual bill is never retried against Stripe', async () => {
    const k = setup({ bill: { status: 'awaiting_payment', collectionMode: 'manual', stripeInvoiceId: null } });
    const r = await k.svc.retryFailedBills(NOW);
    expect(r.checked).toBe(0);
    expect(k.calls.length).toBe(0);
  });

  it('does nothing when Stripe is not configured', async () => {
    const k = setup({ noStripe: true });
    const r = await k.svc.retryFailedBills(NOW);
    expect(r.checked).toBe(0);
    expect(k.bill().retryCount).toBe(0);
  });
});

describe('sendOverdueReminders', () => {
  const manual = (createdDaysAgo: number, extra: Record<string, any> = {}) => ({
    status: 'awaiting_payment', collectionMode: 'manual', stripeInvoiceId: null, createdAt: ago(createdDaysAgo), ...extra,
  });

  it('sends nothing for a bill younger than 7 days', async () => {
    const k = setup({ bill: manual(6) });
    expect((await k.svc.sendOverdueReminders(NOW)).sent).toBe(0);
    expect(k.notes.length).toBe(0);
  });

  it('sends the 7-day reminder once, with the 30-day warning in it', async () => {
    const k = setup({ bill: manual(7) });
    expect((await k.svc.sendOverdueReminders(NOW)).sent).toBe(1);
    expect(k.notes[0].type).toBe(NOTIFICATION_TYPES.TRANSACTION_FEE_DUE);
    expect(k.notes[0].body).toContain('$20.00');
    expect(k.notes[0].body).toContain('switched off');
    expect(k.bill().remindersSent).toEqual([7]);
    // a second run the same day sends nothing more
    expect((await k.svc.sendOverdueReminders(NOW)).sent).toBe(0);
    expect(k.notes.length).toBe(1);
  });

  it('sends the 14-day reminder after the 7-day one', async () => {
    const k = setup({ bill: manual(14, { remindersSent: [7] }) });
    expect((await k.svc.sendOverdueReminders(NOW)).sent).toBe(1);
    expect(k.bill().remindersSent).toEqual([7, 14]);
  });

  it('at 30 days it says the gateways ARE switched off, and that COD / Solvexo Payments are not', async () => {
    const k = setup({ bill: manual(30, { remindersSent: [7, 14] }) });
    await k.svc.sendOverdueReminders(NOW);
    expect(k.notes[0].title).toContain('switched off');
    expect(k.notes[0].body).toContain('Cash on delivery');
  });

  it('also covers a card bill whose payment failed', async () => {
    const k = setup({ bill: { createdAt: ago(8) } });
    expect((await k.svc.sendOverdueReminders(NOW)).sent).toBe(1);
  });

  it('never reminds about a paid bill', async () => {
    const k = setup({ bill: manual(40, { status: 'paid' }) });
    expect((await k.svc.sendOverdueReminders(NOW)).sent).toBe(0);
  });

  it('a long-missed run sends one reminder (the latest due), not one per missed day', async () => {
    const k = setup({ bill: manual(35) });
    await k.svc.sendOverdueReminders(NOW);
    expect(k.notes.length).toBe(1);
    expect(k.notes[0].title).toContain('switched off');
  });
});

describe('careForUnpaidBills', () => {
  it('runs the retries and the reminders and reports both', async () => {
    const k = setup({ bill: { createdAt: ago(8) } });
    const r = await k.svc.careForUnpaidBills(NOW);
    expect(r.checked).toBe(1);
    expect(r.paid).toBe(1);
    // the bill was paid by the retry, so no reminder is due any more
    expect(r.reminders).toBe(0);
  });
});
