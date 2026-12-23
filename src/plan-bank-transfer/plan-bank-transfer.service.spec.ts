/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { PlanBankTransferService } from './plan-bank-transfer.service';
import { UploadService } from '../upload/upload.service';
import { EmailService } from '../otp/services/email.service';
import { SellerPlatformSubscriptionsService } from '../platform-plans/seller-platform-subscriptions.service';
import { AdminConfigService } from '../admin-config/admin-config.service';

// ── A tiny in-memory collection: just the query shapes the service uses ──
const get = (d: any, path: string) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), d);
const eq = (a: any, b: any) => (a instanceof Date || b instanceof Date ? new Date(a).getTime() === new Date(b).getTime() : String(a) === String(b));
function matches(d: any, f: any): boolean {
  return Object.entries(f ?? {}).every(([k, c]: [string, any]) => {
    const v = get(d, k);
    if (c && typeof c === 'object' && !(c instanceof Date) && !Types.ObjectId.isValid(c) && Object.keys(c).some((x) => x.startsWith('$'))) {
      return Object.entries(c).every(([op, x]: [string, any]) => {
        if (op === '$in') return x.some((y: any) => eq(v, y));
        if (op === '$ne') return x === null ? v != null : !eq(v, x);
        if (op === '$lte') return v != null && new Date(v) <= new Date(x);
        if (op === '$gt') return v != null && new Date(v) > new Date(x);
        if (op === '$type') return typeof v === x;
        throw new Error(`op ${op}`);
      });
    }
    return c === null ? v == null : eq(v, c);
  });
}
function collection(rows: any[] = [], unique: string[] = []) {
  const q = (v: any) => {
    const chain: any = { lean: async () => (v ? structuredClone(v) : v), select: () => chain, sort: () => chain, skip: () => chain, limit: () => chain };
    return chain;
  };
  const apply = (d: any, u: any) => { Object.assign(d, structuredClone(u.$set ?? {})); };
  const dup = (d: any) => unique.some((k) => d[k] != null && rows.some((r) => r !== d && eq(r[k], d[k])));
  const m: any = {
    rows,
    findOne: (f: any) => q(rows.find((r) => matches(r, f)) ?? null),
    findById: (id: any) => q(rows.find((r) => eq(r._id, id)) ?? null),
    find: (f: any) => q(rows.filter((r) => matches(r, f))),
    exists: async (f: any) => (rows.some((r) => matches(r, f)) ? { _id: 'x' } : null),
    countDocuments: async (f: any) => rows.filter((r) => matches(r, f)).length,
    aggregate: async () => [],
    create: async (doc: any) => {
      const d = { _id: new Types.ObjectId().toString(), createdAt: new Date(), status: 'awaiting_receipt', ...doc };
      if (dup(d)) throw Object.assign(new Error('dup'), { code: 11000 });
      rows.push(d);
      return { ...d, toObject: () => structuredClone(d) };
    },
    updateOne: async (f: any, u: any, o?: any) => {
      let d = rows.find((r) => matches(r, f));
      if (!d && o?.upsert) { d = { ...f }; rows.push(d); }
      if (!d) return { matchedCount: 0, modifiedCount: 0 };
      const before = structuredClone(d); apply(d, u);
      if (dup(d)) { Object.keys(d).forEach((k) => delete d[k]); Object.assign(d, before); throw Object.assign(new Error('dup'), { code: 11000 }); }
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
  return m;
}

const sellerId = 'seller1';
const storeId = new Types.ObjectId().toString();
const planId = new Types.ObjectId().toString();
const goodReading = { amountPKR: 4999, transactionId: 'FT2612040001', paidAt: new Date().toISOString(), toAccountHint: 'SOLVEXO 5283', reference: null };
const receipt = { buffer: Buffer.from('img'), size: 3, mimetype: 'image/png', originalname: 'r.png' } as any;

function setup(opts: { country?: string | null; baseCurrency?: string | null; reading?: any; sub?: any; settings?: any; company?: any; plan?: any; invoices?: any[] } = {}) {
  const settings = collection([{ key: 'default', enabled: true, accountTitle: 'SOLVEXO', bankName: 'Faysal Bank', iban: 'PK36FAYS0000000000005283', accountNumber: '', qrImageUrl: null, pricesPKR: { [planId]: 4999 }, provisionalDays: 3, ...(opts.settings ?? {}) }]);
  const payments = collection([], ['reference', 'txnKey']);
  const reminders = collection([], []);
  const subs = collection([{ _id: 'sub1', storeId, sellerId, status: 'trial_ended', paymentProvider: 'manual', isDelete: false, platformPlanId: null, currentPeriodEnd: null, ...(opts.sub ?? {}) }]);
  const db: any = { repositories: {
    storeModel: collection([{ _id: storeId, sellerId, isDelete: false, name: 'Pens', country: opts.country === undefined ? 'PK' : opts.country, baseCurrency: opts.baseCurrency === undefined ? 'PKR' : opts.baseCurrency }]),
    platformPlanModel: collection([{ _id: planId, name: 'Grow', monthlyPriceUSD: 18, status: 'active', ...(opts.plan ?? {}) }]),
    platformPlanInvoiceModel: collection(opts.invoices ?? []),
    sellerPlatformSubscriptionModel: subs,
    sellerModel: collection([{ _id: sellerId, email: 'seller@example.com' }]),
  } };
  const subsSvc = {
    bankTransferSnapshot: jest.fn(async () => ({ status: 'trial_ended' })),
    grantBankTransferProvisional: jest.fn(async (_s: string, _p: string, _a: number, until: Date) => { Object.assign(subs.rows[0], { status: 'active', paymentProvider: 'bank_transfer', currentPeriodEnd: until }); }),
    revertBankTransferProvisional: jest.fn(async () => { Object.assign(subs.rows[0], { status: 'trial_ended', currentPeriodEnd: null }); }),
    applyBankTransferPayment: jest.fn(async (_s: string, p: any) => ({ invoice: { _id: 'inv1' }, periodEnd: new Date(p.periodStart.getTime() + 30 * 86_400_000) })),
  };
  const upload = { uploadPrivateFile: jest.fn(async () => ({ publicId: 'private/plan-receipts/x', resourceType: 'image', mimeType: 'image/png', fileName: 'r.png' })), generateExpiringPrivateUrl: jest.fn(() => 'https://signed') };
  const email = { sendMail: jest.fn(async () => true) };
  const moduleRef: any = { get: (t: any) => (t === SellerPlatformSubscriptionsService ? subsSvc : t === UploadService ? upload : t === EmailService ? email : t === AdminConfigService ? { getManualPaymentConfig: async () => opts.company ?? null } : null) };
  const reader: any = { read: jest.fn(async () => (opts.reading === undefined ? goodReading : opts.reading)) };
  const svc = new PlanBankTransferService(settings, payments, reminders, db, reader, moduleRef);
  return { svc, payments, subs, subsSvc, upload, email, reader };
}

describe('Plan bank transfer: seller', () => {
  it('is offered to Pakistan stores only, with the PKR price per plan', async () => {
    const pk = await setup().svc.sellerOverview(storeId, sellerId);
    expect(pk).toEqual(expect.objectContaining({ available: true, plans: [{ platformPlanId: planId, name: 'Grow', monthlyPKR: 4999, intro: null }] }));
    expect(await setup({ country: 'US' }).svc.sellerOverview(storeId, sellerId)).toEqual({ available: false });
    // No country saved counts as Pakistan (the platform default), unless the store is priced in another currency.
    expect(await setup({ country: null, baseCurrency: null }).svc.sellerOverview(storeId, sellerId)).toEqual(expect.objectContaining({ available: true }));
    expect(await setup({ country: null, baseCurrency: 'USD' }).svc.sellerOverview(storeId, sellerId)).toEqual({ available: false });
    expect(await setup({ settings: { enabled: false } }).svc.sellerOverview(storeId, sellerId)).toEqual({ available: false });
    await expect(setup().svc.sellerOverview(storeId, 'someone-else')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('gives an amount and reference, reusing the open request for the same plan', async () => {
    const { svc } = setup();
    const a: any = await svc.requestPayment(storeId, sellerId, planId);
    expect(a).toEqual(expect.objectContaining({ amountPKR: 4999, status: 'awaiting_receipt', reference: expect.stringMatching(/^SVX-\d{4}$/) }));
    expect(((await svc.requestPayment(storeId, sellerId, planId)) as any)._id).toBe(a._id);
  });

  it('refuses a store paying by card', async () => {
    const { svc } = setup({ sub: { paymentProvider: 'stripe', providerSubscriptionId: 'sub_x', status: 'active' } });
    await expect(svc.requestPayment(storeId, sellerId, planId)).rejects.toThrow(/card/);
  });

  it('a passing receipt opens the plan at once for the provisional days', async () => {
    const { svc, subsSvc, payments } = setup();
    const req: any = await svc.requestPayment(storeId, sellerId, planId);
    const res: any = await svc.submitReceipt(storeId, sellerId, req._id, receipt, {});
    expect(res).toEqual(expect.objectContaining({ accepted: true, status: 'provisional' }));
    const until: Date = subsSvc.grantBankTransferProvisional.mock.calls[0][3];
    expect(Math.round((until.getTime() - Date.now()) / 86_400_000)).toBe(3);
    expect(payments.rows[0].txnKey).toBe('FT2612040001');
  });

  it('a short payment is sent back to the seller with the reason, no access', async () => {
    const { svc, subsSvc } = setup({ reading: { ...goodReading, amountPKR: 2000 } });
    const req: any = await svc.requestPayment(storeId, sellerId, planId);
    const res: any = await svc.submitReceipt(storeId, sellerId, req._id, receipt, {});
    expect(res).toEqual(expect.objectContaining({ accepted: false, status: 'awaiting_receipt' }));
    expect(res.problems[0]).toMatch(/less than/);
    expect(subsSvc.grantBankTransferProvisional).not.toHaveBeenCalled();
    await svc.retryReceipt(storeId, sellerId, req._id);
  });

  it('an unreadable receipt goes to finance with no access yet', async () => {
    const { svc, subsSvc } = setup({ reading: null });
    const req: any = await svc.requestPayment(storeId, sellerId, planId);
    const res: any = await svc.submitReceipt(storeId, sellerId, req._id, receipt, { transactionId: 'FT99887766' });
    expect(res).toEqual(expect.objectContaining({ accepted: true, status: 'in_review' }));
    expect(subsSvc.grantBankTransferProvisional).not.toHaveBeenCalled();
  });

  it('never accepts the same transaction twice', async () => {
    const { svc, payments } = setup();
    const a: any = await svc.requestPayment(storeId, sellerId, planId);
    await svc.submitReceipt(storeId, sellerId, a._id, receipt, {});
    payments.rows[0].status = 'approved';
    const b: any = await svc.requestPayment(storeId, sellerId, planId);
    const res: any = await svc.submitReceipt(storeId, sellerId, b._id, receipt, {});
    expect(res.accepted).toBe(false);
    expect(res.problems.join(' ')).toMatch(/already used/);
  });

  it('rejects a file that is not an image or PDF', async () => {
    const { svc } = setup();
    const req: any = await svc.requestPayment(storeId, sellerId, planId);
    await expect(svc.submitReceipt(storeId, sellerId, req._id, { ...receipt, mimetype: 'text/html' }, {})).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('Plan bank transfer: public prices', () => {
  it('shows the fixed PKR price per plan, and nothing while bank transfer is off', async () => {
    expect(await setup().svc.publicPrices()).toEqual({ pricesPKR: { [planId]: 4999 } });
    expect(await setup({ settings: { pricesPKR: { [planId]: 0, 'not-an-id': 5 } } }).svc.publicPrices()).toEqual({ pricesPKR: {} });
    expect(await setup({ settings: { enabled: false } }).svc.publicPrices()).toEqual({ pricesPKR: {} });
  });

  it('never includes the bank account', async () => {
    expect(JSON.stringify(await setup().svc.publicPrices())).not.toMatch(/PK36|Faysal|SOLVEXO/);
  });
});

describe('Plan bank transfer: finance', () => {
  async function provisional(o: any = {}) {
    const s = setup(o);
    const req: any = await s.svc.requestPayment(storeId, sellerId, planId);
    await s.svc.submitReceipt(storeId, sellerId, req._id, receipt, {});
    return { ...s, id: req._id };
  }

  it('approve books a paid month from when the receipt came in', async () => {
    const { svc, subsSvc, id, payments } = await provisional();
    const row: any = await svc.approve(id, { id: 'adm', name: 'Finance' });
    expect(row).toEqual(expect.objectContaining({ status: 'approved', decidedBy: { id: 'adm', name: 'Finance' } }));
    const args = subsSvc.applyBankTransferPayment.mock.calls[0][1];
    expect(args).toEqual(expect.objectContaining({ amountPKR: 4999, amountUSD: 18, transactionId: 'FT2612040001' }));
    expect(Math.abs(args.periodStart.getTime() - new Date(payments.rows[0].submittedAt).getTime())).toBeLessThan(5000);
    expect(payments.rows[0].invoiceId).toBe('inv1');
    await expect(svc.approve(id, { id: 'adm', name: null })).rejects.toThrow(/waiting/);
  });

  it('reject puts the plan back and tells the seller why', async () => {
    const { svc, subsSvc, email, id, payments } = await provisional();
    await expect(svc.reject(id, { id: 'adm', name: null }, '')).rejects.toThrow(/why/);
    await svc.reject(id, { id: 'adm', name: null }, 'Not in the bank statement');
    expect(subsSvc.revertBankTransferProvisional).toHaveBeenCalledWith(storeId, expect.anything(), 'Not in the bank statement');
    expect(payments.rows[0]).toEqual(expect.objectContaining({ status: 'rejected', txnKey: null }));
    await new Promise((r) => setImmediate(r));
    expect(email.sendMail).toHaveBeenCalledWith('seller@example.com', expect.stringMatching(/not confirmed/), expect.stringContaining('Not in the bank statement'));
  });

  it('a failed approval leaves the payment waiting', async () => {
    const { svc, subsSvc, id, payments } = await provisional();
    subsSvc.applyBankTransferPayment.mockRejectedValueOnce(new Error('db down'));
    await expect(svc.approve(id, { id: 'adm', name: null })).rejects.toThrow('db down');
    expect(payments.rows[0].status).toBe('provisional');
  });

  it('settings: needs a valid Pakistani IBAN, and details plus a price before turning on', async () => {
    const { svc } = setup({ settings: { enabled: false, accountTitle: '', iban: '', pricesPKR: {} } });
    await expect(svc.saveSettings('adm', { iban: 'GB00 1234' })).rejects.toThrow(/IBAN/);
    await expect(svc.saveSettings('adm', { enabled: true })).rejects.toThrow(/before turning/);
    const s: any = await svc.saveSettings('adm', { enabled: true, accountTitle: 'SOLVEXO', iban: 'pk36 fays 0000 0000 0000 5283', pricesPKR: { [planId]: 4999.4 } });
    expect(s).toEqual(expect.objectContaining({ enabled: true, iban: 'PK36FAYS0000000000005283', pricesPKR: { [planId]: 4999 } }));
  });
});

describe('Plan bank transfer: intro offer', () => {
  // Grow: $18 a month, intro $2 a month for the first 2 months. PKR 4,999 full → PKR 555 at the intro price.
  const intro = { introOfferEnabled: true, introPriceUSD: 2, introDurationCycles: 2 };

  it('a store that never paid gets the intro price, shown on the plan and charged on the request', async () => {
    const { svc } = setup({ plan: intro });
    const view: any = await svc.sellerOverview(storeId, sellerId);
    expect(view.plans[0]).toEqual(expect.objectContaining({ monthlyPKR: 4999, intro: { amountPKR: 555, month: 1, of: 2 } }));
    const req: any = await svc.requestPayment(storeId, sellerId, planId);
    expect(req).toEqual(expect.objectContaining({ amountPKR: 555, intro: { month: 1, of: 2, fullPKR: 4999 } }));
  });

  it('approval books the intro price with the discount on the invoice, and the intro runs out after its months', async () => {
    const s = setup({ plan: intro, reading: { ...goodReading, amountPKR: 555 } });
    const first: any = await s.svc.requestPayment(storeId, sellerId, planId);
    await s.svc.submitReceipt(storeId, sellerId, first._id, receipt, {});
    await s.svc.approve(first._id, { id: 'adm', name: null });
    expect(s.subsSvc.applyBankTransferPayment.mock.calls[0][1]).toEqual(expect.objectContaining({ amountPKR: 555, amountUSD: 2, intro: { month: 1, of: 2, fullUSD: 18 } }));

    const second: any = await s.svc.requestPayment(storeId, sellerId, planId);
    expect(second).toEqual(expect.objectContaining({ amountPKR: 555, intro: expect.objectContaining({ month: 2 }) }));
    s.payments.rows.find((r: any) => r._id === second._id).status = 'approved';
    const third: any = await s.svc.requestPayment(storeId, sellerId, planId);
    expect(third).toEqual(expect.objectContaining({ amountPKR: 4999, intro: null }));
  });

  it('no intro for a store that already paid by card or at the full price, or when the plan has none', async () => {
    const card = setup({ plan: intro, invoices: [{ _id: 'i', storeId, status: 'paid', paymentMethodType: 'card', amountUSD: 18 }] });
    expect(((await card.svc.requestPayment(storeId, sellerId, planId)) as any).amountPKR).toBe(4999);

    const full = setup({ plan: intro });
    full.payments.rows.push({ _id: 'old', storeId, status: 'approved', intro: null, reference: 'SVX-0001' });
    expect(((await full.svc.requestPayment(storeId, sellerId, planId)) as any).amountPKR).toBe(4999);

    const none = setup({ plan: { ...intro, introOfferEnabled: false } });
    expect(((await none.svc.requestPayment(storeId, sellerId, planId)) as any).amountPKR).toBe(4999);
  });

  it('an open request at a stale price is replaced, and finance sees the intro price in settings', async () => {
    const s = setup({ plan: intro });
    s.payments.rows.push({ _id: 'stale', storeId, platformPlanId: planId, status: 'awaiting_receipt', amountPKR: 4999, reference: 'SVX-0002', createdAt: new Date() });
    const req: any = await s.svc.requestPayment(storeId, sellerId, planId);
    expect(req._id).not.toBe('stale');
    expect(s.payments.rows.find((r: any) => r._id === 'stale').status).toBe('cancelled');
    const admin: any = await s.svc.getSettings();
    expect(admin.plans[0]).toEqual(expect.objectContaining({ monthlyPKR: 4999, intro: { amountPKR: 555, months: 2 } }));
  });

  it('the renewal reminder asks for the intro price while intro months are left', async () => {
    const end = new Date(Date.now() + 6.5 * 86_400_000);
    const s = setup({ plan: intro, sub: { status: 'active', paymentProvider: 'bank_transfer', currentPeriodEnd: end, platformPlanId: planId } });
    s.payments.rows.push({ _id: 'm1', storeId, status: 'approved', intro: { month: 1, of: 2 }, reference: 'SVX-0003' });
    expect(await s.svc.sendRenewalReminders()).toEqual({ sent: 1 });
    expect(s.email.sendMail).toHaveBeenCalledWith('seller@example.com', expect.anything(), expect.stringContaining('PKR 555'));
  });
});

describe('Plan bank transfer: one copy of the bank details', () => {
  it('uses the company account from Payment settings when its own account fields are blank', async () => {
    const company = { accountTitle: 'SOLVEXO', bankName: 'Faysal Bank', iban: 'PK36 FAYS 0000 0000 0000 5283', accountNumber: null };
    const { svc } = setup({ settings: { accountTitle: '', iban: '' }, company });
    const view: any = await svc.sellerOverview(storeId, sellerId);
    expect(view.account).toEqual(expect.objectContaining({ accountTitle: 'SOLVEXO', iban: 'PK36FAYS0000000000005283' }));
    const admin: any = await svc.getSettings();
    expect(admin).toEqual(expect.objectContaining({ accountFrom: 'company', accountTitle: '' }));
    await expect(svc.saveSettings('adm', { enabled: true })).resolves.toEqual(expect.objectContaining({ enabled: true }));
  });

  it('cannot be turned on with no account anywhere', async () => {
    const { svc } = setup({ settings: { enabled: false, accountTitle: '', iban: '' } });
    await expect(svc.saveSettings('adm', { enabled: true })).rejects.toThrow(/before turning/);
  });
});

describe('Plan bank transfer: daily jobs', () => {
  it('an ended bank-transfer period goes past due (then the usual grace and lock), unless finance still has a receipt', async () => {
    const ended = new Date(Date.now() - 3600_000);
    const a = setup({ sub: { status: 'active', paymentProvider: 'bank_transfer', currentPeriodEnd: ended } });
    expect(await a.svc.expireEnded()).toEqual({ moved: 1 });
    expect(a.subs.rows[0]).toEqual(expect.objectContaining({ status: 'past_due', pastDueSince: ended }));

    const b = setup({ sub: { status: 'active', paymentProvider: 'bank_transfer', currentPeriodEnd: ended } });
    b.payments.rows.push({ _id: 'p', storeId, status: 'in_review' });
    expect(await b.svc.expireEnded()).toEqual({ moved: 0 });

    const card = setup({ sub: { status: 'active', paymentProvider: 'manual', currentPeriodEnd: ended } });
    expect(await card.svc.expireEnded()).toEqual({ moved: 0 });
  });

  it('reminds 7 days before, once', async () => {
    const end = new Date(Date.now() + 6.5 * 86_400_000);
    const s = setup({ sub: { status: 'active', paymentProvider: 'bank_transfer', currentPeriodEnd: end, platformPlanId: planId } });
    (s.svc as any).reminders.create = jest.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 11000 }));
    expect(await s.svc.sendRenewalReminders()).toEqual({ sent: 1 });
    expect(s.email.sendMail).toHaveBeenCalledWith('seller@example.com', expect.stringMatching(/renews/), expect.stringContaining('PKR 4,999'));
    expect(await s.svc.sendRenewalReminders()).toEqual({ sent: 0 });
  });
});
