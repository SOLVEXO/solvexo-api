/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { CustomInvoicesService } from './custom-invoices.service';
import { CustomInvoiceSchedulesService } from './custom-invoice-schedules.service';
import { BUSY } from '../common/job-lease/job-lease.service';
import { UploadService } from '../upload/upload.service';
import { EmailService } from '../otp/services/email.service';
import { AdminConfigService } from '../admin-config/admin-config.service';
import { PlatformTaxService } from '../platform-tax/platform-tax.service';
import { customInvoiceEntries } from '../company-book/company-book.rules';

jest.mock('../draft-orders/draft-order-invoice.util', () => ({ fetchInvoiceLogo: async () => null }));

// ── A small in-memory collection: the query and update shapes these services use ──
const get = (d: any, path: string) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), d);
const setPath = (d: any, path: string, v: any) => { const ks = path.split('.'); let o = d; for (const k of ks.slice(0, -1)) o = o[k] ??= {}; o[ks.at(-1)!] = v; };
const eq = (a: any, b: any) => (a instanceof Date || b instanceof Date ? new Date(a).getTime() === new Date(b).getTime() : String(a) === String(b));
function matches(d: any, f: any): boolean {
  return Object.entries(f ?? {}).every(([k, c]: [string, any]) => {
    if (k === '$or') return c.some((x: any) => matches(d, x));
    const v = get(d, k);
    if (c instanceof RegExp) return c.test(String(v ?? ''));
    if (c && typeof c === 'object' && !(c instanceof Date) && Object.keys(c).some((x) => x.startsWith('$'))) {
      return Object.entries(c).every(([op, x]: [string, any]) => {
        if (op === '$in') return x.some((y: any) => eq(v, y));
        if (op === '$ne') return x === null ? v != null : Array.isArray(v) ? !v.includes(x) : !eq(v, x);
        if (op === '$lte') return v != null && new Date(v) <= new Date(x);
        if (op === '$lt') return v != null && new Date(v) < new Date(x);
        if (op === '$gte') return v != null && new Date(v) >= new Date(x);
        if (op === '$gt') return v != null && new Date(v) > new Date(x);
        if (op === '$type') return typeof v === x;
        throw new Error(`op ${op}`);
      });
    }
    return c === null ? v == null : eq(v, c);
  });
}
function collection(rows: any[] = [], unique: string[] = [], defaults: any = {}) {
  const q = (v: any) => { const chain: any = { lean: async () => (v ? structuredClone(v) : v), select: () => chain, sort: () => chain, skip: () => chain, limit: () => chain }; return chain; };
  const apply = (d: any, u: any) => {
    for (const [k, v] of Object.entries(u.$set ?? {})) setPath(d, k, structuredClone(v));
    for (const [k, v] of Object.entries(u.$push ?? {})) { const a = get(d, k) ?? []; a.push(structuredClone(v)); setPath(d, k, a); }
    for (const [k, v] of Object.entries(u.$addToSet ?? {})) { const a = get(d, k) ?? []; if (!a.includes(v)) a.push(v); setPath(d, k, a); }
    for (const [k, v] of Object.entries(u.$inc ?? {})) setPath(d, k, (get(d, k) ?? 0) + (v as number));
  };
  const dup = (d: any) => unique.some((k) => get(d, k) != null && rows.some((r) => r !== d && eq(get(r, k), get(d, k))));
  const m: any = {
    rows,
    db: { collection: (name: string) => ({ findOne: async () => (name === 'plan_bank_payments' ? m.planPayment ?? null : null) }) },
    findOne: (f: any) => q(rows.find((r) => matches(r, f)) ?? null),
    findById: (id: any) => q(rows.find((r) => eq(r._id, id)) ?? null),
    find: (f: any) => q(rows.filter((r) => matches(r, f))),
    exists: async (f: any) => (rows.some((r) => matches(r, f)) ? { _id: 'x' } : null),
    countDocuments: async (f: any) => rows.filter((r) => matches(r, f)).length,
    aggregate: async () => [],
    create: async (doc: any) => {
      const d = { _id: new Types.ObjectId().toString(), createdAt: new Date(), ...structuredClone(defaults), ...structuredClone(doc) };
      if (dup(d)) throw Object.assign(new Error('dup'), { code: 11000 });
      rows.push(d);
      return { ...d, toObject: () => structuredClone(d) };
    },
    updateOne: async (f: any, u: any, o?: any) => {
      let d = rows.find((r) => matches(r, f));
      if (!d && o?.upsert) { d = { _id: f._id ?? new Types.ObjectId().toString(), ...f }; rows.push(d); }
      if (!d) return { matchedCount: 0, modifiedCount: 0 };
      const before = structuredClone(d); apply(d, u);
      if (dup(d)) { Object.keys(d).forEach((k) => delete d[k]); Object.assign(d, before); throw Object.assign(new Error('dup'), { code: 11000 }); }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    findOneAndUpdate: (f: any, u: any, o?: any) => ({ lean: async () => { const r = await m.updateOne(f, u, o); return r.matchedCount ? structuredClone(rows.find((x) => matches(x, f)) ?? rows.at(-1)) : null; }, then: (res: any) => m.updateOne(f, u, o).then(() => res(structuredClone(rows.find((x) => eq(x._id, f._id)))) ) }),
    deleteOne: async (f: any) => { const i = rows.findIndex((r) => matches(r, f)); if (i < 0) return { deletedCount: 0 }; rows.splice(i, 1); return { deletedCount: 1 }; },
  };
  return m;
}

const admin = { id: 'a1', name: 'Finance' };
const sellerId = 'seller1';
const storeId = new Types.ObjectId().toString();
const receipt = { buffer: Buffer.from('img'), size: 3, mimetype: 'image/png', originalname: 'r.png' } as any;

function setup(opts: { reading?: any; stripe?: any } = {}) {
  const invoices = collection([], ['number', 'publicToken', 'bankPayment.txnKey', 'runKey'], { status: 'draft', events: [], remindersSent: [], bankPayment: null, viewedAt: null });
  const clients = collection([], [], { archived: false, cc: [], address: [] });
  const items = collection();
  const settings = collection([{ key: 'default', prefix: 'CINV', accent: '#D97757', supportEmail: 'billing@example.test', daysUntilDue: 14, reminders: true, accountTitle: 'SOLVEXO', bankName: 'Faysal Bank', iban: 'PK36FAYS0000000000005283', accountNumber: '' }]);
  const counters = collection();
  const stores = collection([{ _id: storeId, name: 'Ali Mart', sellerId, country: 'PK', isDelete: false }]);
  const sellers = collection([{ _id: sellerId, email: 'ali@example.test' }]);
  const db: any = { repositories: { subscriptionCounterModel: counters, storeModel: stores, sellerModel: sellers } };
  const sent: { to: string; subject: string; attachments?: any[] }[] = [];
  const email = { sendMail: jest.fn(async (to: string, subject: string, _h: string, _r: any, _x: any, attachments?: any[]) => { sent.push({ to, subject, attachments }); return true; }) };
  const upload = { uploadPrivateFile: jest.fn(async () => ({ publicId: 'p/1', resourceType: 'image', mimeType: 'image/png', fileName: 'r.png' })), generateExpiringPrivateUrl: jest.fn(() => 'https://signed') };
  const tax = { getSettings: jest.fn(async () => ({ legalName: 'Solvexo (Pvt) Ltd', address: 'Lahore', ntn: '1234567-8', rates: [{ id: 'r', country: 'PK', label: 'Sales Tax', ratePercent: 16, status: 'confirmed', effectiveFrom: null }] })), rateForStore: jest.fn(async () => ({ ratePercent: 16, label: 'Sales Tax', country: 'PK' })) };
  const services = new Map<any, any>([[UploadService, upload], [EmailService, email], [AdminConfigService, { getManualPaymentConfig: async () => null }], [PlatformTaxService, tax]]);
  const moduleRef: any = { get: (t: any) => services.get(t) };
  const reader: any = { read: jest.fn(async () => opts.reading ?? null) };
  const svc = new CustomInvoicesService(invoices, clients, items, settings, db, reader, moduleRef);
  (svc as any).stripe = opts.stripe ?? null;
  return { svc, invoices, clients, sent, email, upload, reader, tax };
}

async function openInvoice(s: ReturnType<typeof setup>, currency: 'USD' | 'PKR' = 'USD', extra: any = {}) {
  const client: any = await s.svc.createClient({ name: 'Acme', email: 'pay@acme.test', country: 'US' });
  const draft: any = await s.svc.create({ clientId: client._id, currency, lines: [{ description: 'Theme design', quantity: 1, unitAmount: currency === 'PKR' ? 50000 : 400 }], internalNote: 'secret', ...extra }, admin);
  const inv: any = await s.svc.finalize(draft._id, admin);
  const token = s.invoices.rows.find((r: any) => r._id === inv._id).publicToken;
  return { client, inv, token };
}

describe('CustomInvoicesService', () => {
  it('finalizes a draft: number, pay link, due date, frozen client', async () => {
    const s = setup();
    const { inv, client } = await openInvoice(s);
    expect(inv.status).toBe('open');
    expect(inv.number).toMatch(/^CINV-\d{6}-000001$/);
    expect(inv.payUrl).toMatch(/\/invoice\/[0-9a-f]{48}$/);
    expect(new Date(inv.dueDate).getTime() - new Date(inv.issueDate).getTime()).toBe(14 * 86_400_000);
    await s.svc.updateClient(client._id, { name: 'Acme Renamed' });
    expect((await s.svc.get(inv._id)).client.name).toBe('Acme');
    await expect(s.svc.finalize(inv._id, admin)).rejects.toThrow('already finalized');
  });

  it('will not finalize an empty or zero invoice', async () => {
    const s = setup();
    const c: any = await s.svc.createClient({ name: 'Acme', email: 'pay@acme.test' });
    const d: any = await s.svc.create({ clientId: c._id, currency: 'USD', lines: [] }, admin);
    await expect(s.svc.finalize(d._id, admin)).rejects.toThrow('at least one line');
  });

  it('keeps a sent invoice’s amounts: only texts and the due date change', async () => {
    const s = setup();
    const { inv } = await openInvoice(s);
    await expect(s.svc.update(inv._id, { lines: [] }, admin)).rejects.toThrow('Void it and duplicate');
    const after: any = await s.svc.update(inv._id, { memo: 'Thanks!', dueDate: '2030-01-01' }, admin);
    expect(after.memo).toBe('Thanks!');
    expect(after.total).toBe(400);
    await expect(s.svc.remove(inv._id)).rejects.toThrow('Only a draft');
  });

  it('allows bank transfer on PKR invoices only', async () => {
    const s = setup();
    const c: any = await s.svc.createClient({ name: 'Acme', email: 'pay@acme.test' });
    const usd: any = await s.svc.create({ clientId: c._id, currency: 'USD', lines: [{ description: 'x', quantity: 1, unitAmount: 1 }], paymentMethods: { card: true, bankTransfer: true } }, admin);
    expect(usd.paymentMethods).toEqual({ card: true, bankTransfer: false });
  });

  it('bills a store: name and email from the store, tax suggested for its country', async () => {
    const s = setup();
    const c: any = await s.svc.createClient({ kind: 'store', storeId });
    expect(c).toMatchObject({ kind: 'store', storeId, name: 'Ali Mart', email: 'ali@example.test', currency: 'PKR' });
    expect((await s.svc.createClient({ kind: 'store', storeId }))._id).toBe(c._id);
    expect(await s.svc.suggestTax(c._id)).toEqual({ ratePercent: 16, label: 'Sales Tax', reason: 'ok' });
    const ext: any = await s.svc.createClient({ name: 'Bob', email: 'bob@x.test', country: 'AE' });
    expect((await s.svc.suggestTax(ext._id)).ratePercent).toBe(0);
  });

  it('emails the invoice with the PDF to the client and CC', async () => {
    const s = setup();
    const c: any = await s.svc.createClient({ name: 'Acme', email: 'pay@acme.test', cc: 'ops@acme.test' });
    const d: any = await s.svc.create({ clientId: c._id, currency: 'USD', lines: [{ description: 'Setup', quantity: 1, unitAmount: 250 }] }, admin);
    const inv: any = await s.svc.send(d._id, admin, { message: 'As agreed' });
    expect(inv.status).toBe('open');
    expect(inv.sentAt).toBeTruthy();
    expect(s.sent.map((m) => m.to)).toEqual(['pay@acme.test', 'ops@acme.test']);
    expect(s.sent[0].attachments?.[0].content.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('public page: no internal note, marks viewed, card and bank offered on a PKR invoice', async () => {
    const s = setup({ stripe: {} });
    const { token, inv } = await openInvoice(s, 'PKR', { paymentMethods: { card: true, bankTransfer: true } });
    const v: any = await s.svc.publicView(token);
    expect(JSON.stringify(v)).not.toContain('secret');
    expect(v.pay.card).toBe(true);
    expect(v.pay.bank).toMatchObject({ accountTitle: 'SOLVEXO', reference: inv.number });
    expect((await s.svc.get(inv._id)).viewedAt).toBeTruthy();
    await expect(s.svc.publicView('nope')).rejects.toThrow('not found');
  });

  it('card: paid only when Stripe’s amount matches; a second payment is flagged for refund', async () => {
    const s = setup();
    const { inv } = await openInvoice(s);
    await s.svc.onPaymentIntentSucceeded({ id: 'pi_bad', amount: 100, currency: 'usd', metadata: { customInvoiceId: inv._id } });
    expect((await s.svc.get(inv._id)).status).toBe('open');
    await s.svc.onPaymentIntentSucceeded({ id: 'pi_1', amount: 40000, currency: 'usd', created: 1_700_000_000, metadata: { customInvoiceId: inv._id } });
    const paid: any = await s.svc.get(inv._id);
    expect(paid).toMatchObject({ status: 'paid', paymentMethodType: 'card', paymentReference: 'pi_1' });
    await s.svc.onPaymentIntentSucceeded({ id: 'pi_2', amount: 40000, currency: 'usd', metadata: { customInvoiceId: inv._id } });
    expect((await s.svc.get(inv._id)).events.some((e: any) => e.type === 'needs_refund')).toBe(true);
    await s.svc.onPaymentIntentSucceeded({ id: 'pi_other', amount: 1, currency: 'usd', metadata: {} }); // not ours: ignored
  });

  it('card: creates a PaymentIntent for the amount due with the invoice in its metadata', async () => {
    const create = jest.fn(async (p: any) => ({ id: 'pi_new', client_secret: 'sec', amount: p.amount, status: 'requires_payment_method' }));
    const s = setup({ stripe: { paymentIntents: { create, retrieve: jest.fn() } } });
    const { token, inv } = await openInvoice(s, 'PKR');
    const res: any = await s.svc.createCardPayment(token);
    expect(res).toEqual({ clientSecret: 'sec', amount: 50000, currency: 'PKR' });
    expect(create.mock.calls[0][0]).toMatchObject({ amount: 5_000_000, currency: 'pkr', metadata: { customInvoiceId: inv._id, purpose: 'custom_invoice' } });
  });

  it('bank transfer: a receipt that checks out waits for finance, who confirm it', async () => {
    const reading = { amountPKR: 50000, transactionId: 'FT2612040001', paidAt: new Date().toISOString(), toAccountHint: 'SOLVEXO 5283', reference: null };
    const s = setup({ reading });
    const { token, inv } = await openInvoice(s, 'PKR', { paymentMethods: { card: false, bankTransfer: true } });
    expect(await s.svc.submitBankReceipt(token, receipt, {})).toEqual({ accepted: true, problems: [] });
    expect((await s.svc.publicView(token)).pay.bankPayment?.status).toBe('in_review');
    await expect(s.svc.submitBankReceipt(token, receipt, {})).rejects.toThrow('already being confirmed');
    await expect(s.svc.markPaid(inv._id, admin, { method: 'cash' })).rejects.toThrow('Confirm it instead');
    expect(s.sent.some((m) => m.to === 'billing@example.test')).toBe(true);
    const paid: any = await s.svc.approveBankPayment(inv._id, admin);
    expect(paid).toMatchObject({ status: 'paid', paymentMethodType: 'bank_transfer', paymentReference: 'FT2612040001' });
    expect(paid.bankPayment.status).toBe('approved');
  });

  it('bank transfer: a short receipt is refused at once; a reused transaction is refused', async () => {
    const s = setup({ reading: { amountPKR: 20000, transactionId: 'FT2612040001', paidAt: new Date().toISOString(), toAccountHint: 'SOLVEXO 5283', reference: null } });
    const { token } = await openInvoice(s, 'PKR', { paymentMethods: { card: false, bankTransfer: true } });
    const res: any = await s.svc.submitBankReceipt(token, receipt, {});
    expect(res.accepted).toBe(false);
    expect(res.problems[0]).toMatch(/less than/);
    expect(s.upload.uploadPrivateFile).not.toHaveBeenCalled();

    const s2 = setup({ reading: { amountPKR: 50000, transactionId: 'FT2612040001', paidAt: new Date().toISOString(), toAccountHint: 'SOLVEXO', reference: null } });
    const { token: t2 } = await openInvoice(s2, 'PKR', { paymentMethods: { card: false, bankTransfer: true } });
    s2.invoices.planPayment = { _id: 'x' }; // the same transaction already paid a plan
    expect((await s2.svc.submitBankReceipt(t2, receipt, {})).problems[0]).toMatch(/already used/);
  });

  it('bank transfer: finance rejects with a reason, the client is told and can upload again', async () => {
    const s = setup({ reading: null });
    const { token, inv } = await openInvoice(s, 'PKR', { paymentMethods: { card: false, bankTransfer: true } });
    expect((await s.svc.submitBankReceipt(token, receipt, { transactionId: 'TID998877', amountPKR: '50000' })).accepted).toBe(true); // unreadable → finance checks by hand
    await expect(s.svc.rejectBankPayment(inv._id, admin, '')).rejects.toBeInstanceOf(BadRequestException);
    const after: any = await s.svc.rejectBankPayment(inv._id, admin, 'Not in the bank statement');
    expect(after.status).toBe('open');
    expect(after.bankPayment).toMatchObject({ status: 'rejected', rejectReason: 'Not in the bank statement', txnKey: null });
    expect(s.sent.some((m) => m.to === 'pay@acme.test' && /could not be confirmed/.test(m.subject))).toBe(true);
    expect((await s.svc.publicView(token)).pay.bank).toBeTruthy();
  });

  it('finance marks paid, voids and writes off only unpaid finalized invoices', async () => {
    const s = setup();
    const { inv } = await openInvoice(s);
    await expect(s.svc.markPaid(inv._id, admin, { method: 'gold' })).rejects.toThrow('how it was paid');
    expect((await s.svc.markPaid(inv._id, admin, { method: 'cash', reference: 'R-1' })).status).toBe('paid');
    await expect(s.svc.void(inv._id, admin)).rejects.toThrow('Only an unpaid');
    const b = await openInvoice(s);
    expect((await s.svc.markUncollectible(b.inv._id, admin)).status).toBe('uncollectible');
    expect((await s.svc.void(b.inv._id, admin, 'Duplicate')).status).toBe('void');
    const dup: any = await s.svc.duplicate(b.inv._id, admin);
    expect(dup).toMatchObject({ status: 'draft', total: 400 });
    expect(dup.number ?? null).toBeNull();
  });

  it('sellers see their store’s invoices (never drafts), and only their own', async () => {
    const s = setup();
    const c: any = await s.svc.createClient({ kind: 'store', storeId });
    const d: any = await s.svc.create({ clientId: c._id, currency: 'PKR', lines: [{ description: 'Product photos', quantity: 10, unitAmount: 500 }] }, admin);
    expect(await s.svc.listForStore(storeId, sellerId)).toEqual([]);
    await s.svc.finalize(d._id, admin);
    const rows = await s.svc.listForStore(storeId, sellerId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ total: 5000, currency: 'PKR', summary: 'Product photos', status: 'open' });
    await expect(s.svc.listForStore(storeId, 'someone-else')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('reminds once per step: 3 days before, on the due date, a week late', async () => {
    const due = new Date('2027-03-10T00:00:00Z');
    expect(CustomInvoicesService.reminderFor(due, new Date('2027-03-06T00:00:00Z'))).toBeNull();
    expect(CustomInvoicesService.reminderFor(due, new Date('2027-03-07T10:00:00Z'))).toBe('before3');
    expect(CustomInvoicesService.reminderFor(due, new Date('2027-03-11T10:00:00Z'))).toBe('due');
    expect(CustomInvoicesService.reminderFor(due, new Date('2027-03-18T10:00:00Z'))).toBe('after7');

    const s = setup();
    const { inv } = await openInvoice(s);
    const row = s.invoices.rows.find((r: any) => r._id === inv._id);
    row.sentAt = new Date(); row.dueDate = new Date(Date.now() - 86_400_000);
    expect((await s.svc.sendReminders()).sent).toBe(1);
    expect((await s.svc.sendReminders()).sent).toBe(0);
  });

  it('posts to the company books: PKR as is, USD at the day’s rate, outside clients by client id', () => {
    const base = { _id: 'i1', number: 'CINV-1', total: 11600, taxAmount: 1600, paidAt: new Date('2027-01-05'), clientId: 'c1' };
    const [bill, pay] = customInvoiceEntries({ ...base, currency: 'PKR', paymentMethodType: 'bank_transfer', client: { kind: 'external', name: 'Acme' } } as any, null);
    expect(bill.lines.map((l: any) => [l.accountKey, l.debitMinor, l.creditMinor, l.partyId ?? null])).toEqual([
      ['receivables', 1_160_000, 0, 'client:c1'], ['other_revenue', 0, 1_000_000, null], ['sales_tax_payable', 0, 160_000, null],
    ]);
    expect(pay.lines[0]).toMatchObject({ accountKey: 'bank', debitMinor: 1_160_000 });
    const [usd, usdPay] = customInvoiceEntries({ ...base, total: 100, taxAmount: 0, currency: 'USD', paymentMethodType: 'card', client: { kind: 'store', storeId: 's1', name: 'Ali' } } as any, 280);
    expect(usd.lines[0]).toMatchObject({ partyId: 's1', debitMinor: 2_800_000 });
    expect(usdPay.lines[0].accountKey).toBe('gateway_clearing');
  });
});

describe('CustomInvoiceSchedulesService', () => {
  function sched() {
    const s = setup();
    const schedules = collection([], [], { runCount: 0, status: 'active', lastError: null });
    const lease: any = { withLease: async (_k: string, _t: number, fn: any) => fn({}) };
    const svc = new CustomInvoiceSchedulesService(schedules, s.invoices, s.svc, lease);
    return { ...s, schedules, sched: svc };
  }

  it('makes one sent invoice per run and moves to the next month', async () => {
    const t = sched();
    const c: any = await t.svc.createClient({ name: 'Acme', email: 'pay@acme.test' });
    const start = new Date(Date.now() + 60_000);
    const sc: any = await t.sched.create({ clientId: c._id, currency: 'USD', interval: 'month', startDate: start.toISOString(), endAfterCount: 2, lines: [{ description: 'Maintenance', quantity: 1, unitAmount: 99 }] }, admin);
    expect(sc.name).toBe('Maintenance');
    expect((await t.sched.runDue(new Date(start.getTime() - 1))).made).toBe(0);
    expect((await t.sched.runDue(new Date(start.getTime() + 1000))).made).toBe(1);
    const inv = t.invoices.rows[0];
    expect(inv).toMatchObject({ status: 'open', scheduleId: sc._id, runKey: 'run-0', total: 99 });
    expect(inv.sentAt).toBeTruthy();
    const after: any = await t.sched.get(sc._id);
    expect(new Date(after.nextRunAt).getUTCMonth()).toBe((start.getUTCMonth() + 1) % 12);
    expect((await t.sched.runDue(new Date(start.getTime() + 1000))).made).toBe(0); // not due again yet
    await t.sched.runNow(sc._id);
    expect((await t.sched.get(sc._id))).toMatchObject({ status: 'ended', nextRunAt: null, runCount: 2 });
    await expect(t.sched.runNow(sc._id)).rejects.toThrow('Only an active');
  });

  it('pausing and resuming never back-fills missed months', async () => {
    const t = sched();
    const c: any = await t.svc.createClient({ name: 'Acme', email: 'pay@acme.test' });
    const sc: any = await t.sched.create({ clientId: c._id, currency: 'USD', interval: 'month', lines: [{ description: 'Hosting', quantity: 1, unitAmount: 10 }] }, admin);
    await t.sched.pause(sc._id);
    t.schedules.rows[0].nextRunAt = new Date(Date.now() - 70 * 86_400_000);
    const resumed: any = await t.sched.resume(sc._id);
    expect(new Date(resumed.nextRunAt).getTime()).toBeGreaterThanOrEqual(Date.now() - 1000);
    expect(BUSY).toBeDefined();
  });
});
