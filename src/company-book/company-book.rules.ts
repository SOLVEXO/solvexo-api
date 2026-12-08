/* eslint-disable prettier/prettier */
/**
 * Solvexo's own books (the company, not a seller's store): the chart of accounts and the posting rules that turn
 * one money record (a plan payment, a partner payout, an approved payroll, an expense…) into one balanced entry.
 * Pure — no database — so every rule is tested on plain objects. The book is kept in PKR; amounts are integer paisa.
 * Statements reuse the seller engine's pure functions (accounting/statements.util, trial-balance.util).
 */
import type { AccountType } from '../accounting/chart.const';
import { finalize, type DraftLine, type EntryDraft } from '../accounting/posting-rules.util';

export interface BookAccount { key: string; code: string; name: string; type: AccountType; group: string; system?: boolean }

export const BOOK_ACCOUNTS: BookAccount[] = [
  // Assets
  { key: 'cash', code: '1000', name: 'Cash in hand', type: 'asset', group: 'Cash and bank' },
  { key: 'bank', code: '1010', name: 'Bank account', type: 'asset', group: 'Cash and bank' },
  { key: 'wallet', code: '1020', name: 'JazzCash / Easypaisa', type: 'asset', group: 'Cash and bank' },
  { key: 'gateway_clearing', code: '1030', name: 'Card payments not yet in the bank (Stripe)', type: 'asset', group: 'Cash and bank' },
  { key: 'receivables', code: '1100', name: 'Subscribers owe us', type: 'asset', group: 'Receivables' },
  { key: 'employee_advances', code: '1200', name: 'Staff advances and loans', type: 'asset', group: 'Receivables' },
  { key: 'fixed_assets', code: '1500', name: 'Fixed assets (cost)', type: 'asset', group: 'Fixed assets' },
  { key: 'accumulated_depreciation', code: '1590', name: 'Accumulated depreciation', type: 'asset', group: 'Fixed assets' },
  // Liabilities
  { key: 'payables', code: '2000', name: 'Suppliers we owe', type: 'liability', group: 'Payables' },
  { key: 'salaries_payable', code: '2100', name: 'Salaries payable', type: 'liability', group: 'Payroll' },
  { key: 'salary_tax_payable', code: '2110', name: 'Income tax withheld from salaries', type: 'liability', group: 'Payroll' },
  { key: 'eobi_payable', code: '2120', name: 'EOBI payable', type: 'liability', group: 'Payroll' },
  { key: 'wht_payable', code: '2130', name: 'Tax withheld from partner commission', type: 'liability', group: 'Taxes' },
  { key: 'sales_tax_payable', code: '2300', name: 'Sales tax collected', type: 'liability', group: 'Taxes' },
  { key: 'loans_payable', code: '2500', name: 'Loans', type: 'liability', group: 'Loans' },
  // Equity
  { key: 'owner_capital', code: '3000', name: "Owner's capital", type: 'equity', group: 'Equity' },
  { key: 'owner_drawings', code: '3100', name: "Owner's drawings", type: 'equity', group: 'Equity' },
  { key: 'retained_earnings', code: '3200', name: 'Retained earnings (opening)', type: 'equity', group: 'Equity' },
  // Income
  { key: 'subscription_revenue', code: '4000', name: 'Subscription revenue', type: 'income', group: 'Revenue' },
  { key: 'fee_revenue', code: '4100', name: 'Transaction fee revenue', type: 'income', group: 'Revenue' },
  { key: 'other_revenue', code: '4200', name: 'Other revenue', type: 'income', group: 'Revenue' },
  { key: 'refunds', code: '4900', name: 'Refunds to subscribers', type: 'income', group: 'Revenue' },
  { key: 'other_income', code: '4950', name: 'Other income (staff deductions, gains)', type: 'income', group: 'Other income' },
  // Expenses
  { key: 'salaries', code: '5000', name: 'Salaries', type: 'expense', group: 'Staff' },
  { key: 'allowances', code: '5010', name: 'Allowances (petrol, lunch…)', type: 'expense', group: 'Staff' },
  { key: 'staff_commission', code: '5020', name: 'Staff commission and incentives', type: 'expense', group: 'Staff' },
  { key: 'staff_bonus', code: '5030', name: 'Staff bonuses', type: 'expense', group: 'Staff' },
  { key: 'staff_claims', code: '5040', name: 'Staff expense claims', type: 'expense', group: 'Staff' },
  { key: 'eobi_expense', code: '5050', name: 'EOBI (employer share)', type: 'expense', group: 'Staff' },
  { key: 'partner_commission', code: '5100', name: 'Partner commission', type: 'expense', group: 'Sales' },
  { key: 'marketing', code: '5110', name: 'Marketing and ads', type: 'expense', group: 'Sales' },
  { key: 'gateway_fees', code: '5200', name: 'Payment gateway and bank charges', type: 'expense', group: 'Operations' },
  { key: 'hosting', code: '5210', name: 'Hosting, software and internet', type: 'expense', group: 'Operations' },
  { key: 'rent', code: '5300', name: 'Rent', type: 'expense', group: 'Office' },
  { key: 'utilities', code: '5310', name: 'Utilities', type: 'expense', group: 'Office' },
  { key: 'office', code: '5320', name: 'Office and general', type: 'expense', group: 'Office' },
  { key: 'professional_fees', code: '5400', name: 'Legal and professional fees', type: 'expense', group: 'Office' },
  { key: 'depreciation', code: '5500', name: 'Depreciation', type: 'expense', group: 'Office' },
  { key: 'other_expenses', code: '5900', name: 'Other expenses', type: 'expense', group: 'Office' },
].map((a) => ({ ...a, type: a.type as AccountType, system: true }));

/** Where money is paid from / received into. */
export const MONEY_ACCOUNTS = ['cash', 'bank', 'wallet', 'gateway_clearing', 'payables'] as const;
export type MoneyAccount = (typeof MONEY_ACCOUNTS)[number];
export const accountForMethod = (method?: string | null): MoneyAccount =>
  method === 'cash' ? 'cash' : method === 'jazzcash' || method === 'easypaisa' ? 'wallet' : 'bank';

/** PKR → paisa. */
export const paisa = (pkr: number) => Math.round((Number(pkr) || 0) * 100);
/** USD at a PKR rate → paisa. */
export const usdPaisa = (usd: number, pkrPerUSD: number) => Math.round((Number(usd) || 0) * pkrPerUSD * 100);

const dr = (accountKey: string, amount: number, memo = '', partyId?: string | null): DraftLine & { partyId?: string | null } => ({ accountKey, debitMinor: amount, creditMinor: 0, memo, ...(partyId ? { partyId } : {}) });
const cr = (accountKey: string, amount: number, memo = '', partyId?: string | null): DraftLine & { partyId?: string | null } => ({ accountKey, debitMinor: 0, creditMinor: amount, memo, ...(partyId ? { partyId } : {}) });
const draft = (sourceType: string, sourceId: string, sourceKey: string, date: Date, reference: string, memo: string, lines: DraftLine[]): EntryDraft =>
  finalize({ sourceType, sourceId, sourceKey, date, reference, memo, lines });

// ── Subscribers ──────────────────────────────────────────────────────────────

export interface InvoiceLike {
  _id: string; storeId: string; invoiceNumber?: string | null; amountUSD: number; subtotalUSD?: number | null; taxAmountUSD?: number | null;
  paidAt: Date | string; paymentMethodType?: string | null; refundedAmountUSD?: number | null;
}
const isManualPayment = (t?: string | null) => !!t && /manual|bank|transfer|cash/i.test(t);

/** A paid plan invoice: billed to the subscriber (revenue + tax), then paid (card money lands in Stripe first). */
export function invoiceEntries(inv: InvoiceLike, pkrPerUSD: number, storeName: string): EntryDraft[] {
  const date = new Date(inv.paidAt);
  const gross = usdPaisa(inv.amountUSD, pkrPerUSD);
  const tax = Math.min(gross, usdPaisa(inv.taxAmountUSD ?? 0, pkrPerUSD));
  const ref = inv.invoiceNumber || String(inv._id);
  const note = `$${(inv.amountUSD ?? 0).toFixed(2)} at ${pkrPerUSD} PKR/USD`;
  const into = isManualPayment(inv.paymentMethodType) ? 'bank' : 'gateway_clearing';
  return [
    draft('plan_invoice', String(inv._id), `invoice:${inv._id}`, date, ref, `Plan subscription — ${storeName} (${note})`, [
      dr('receivables', gross, 'Billed', inv.storeId),
      cr('subscription_revenue', gross - tax),
      cr('sales_tax_payable', tax),
    ]),
    draft('plan_payment', String(inv._id), `invoice-paid:${inv._id}`, date, ref, `Payment received — ${storeName}`, [
      dr(into, gross),
      cr('receivables', gross, 'Paid', inv.storeId),
    ]),
  ];
}

/** Refund growth since what the books already show (refunds are a running total on the invoice). */
export function refundEntry(inv: InvoiceLike, pkrPerUSD: number, alreadyPaisa: number, storeName: string, date: Date): EntryDraft | null {
  const total = usdPaisa(inv.refundedAmountUSD ?? 0, pkrPerUSD);
  const delta = total - alreadyPaisa;
  if (delta <= 0) return null;
  const into = isManualPayment(inv.paymentMethodType) ? 'bank' : 'gateway_clearing';
  return draft('plan_refund', String(inv._id), `invoice-refund:${inv._id}:${total}`, date, inv.invoiceNumber || String(inv._id), `Refund — ${storeName}`, [
    dr('refunds', delta, 'Refunded', inv.storeId),
    cr(into, delta),
  ]);
}

export interface FeeBillLike { _id: string; storeId: string; periodKey?: string; amountUSD: number; taxAmountUSD?: number | null; paidAt: Date | string; collectionMode?: string | null }
/** A paid transaction-fee bill: fees billed net, Solvexo's tax on top. */
export function feeBillEntry(b: FeeBillLike, pkrPerUSD: number, storeName: string): EntryDraft {
  const net = usdPaisa(b.amountUSD, pkrPerUSD), tax = usdPaisa(b.taxAmountUSD ?? 0, pkrPerUSD);
  return draft('fee_bill', String(b._id), `fee-bill:${b._id}`, new Date(b.paidAt), `Fees ${b.periodKey ?? ''}`.trim(), `Transaction fees — ${storeName}`, [
    dr(b.collectionMode === 'manual' ? 'bank' : 'gateway_clearing', net + tax),
    cr('fee_revenue', net, '', b.storeId),
    cr('sales_tax_payable', tax),
  ]);
}

export interface CustomInvoiceLike {
  _id: string; number?: string | null; currency: 'USD' | 'PKR'; total: number; taxAmount?: number | null; paidAt: Date | string;
  paymentMethodType?: string | null; client: { kind: 'store' | 'external'; storeId?: string | null; name: string; company?: string | null }; clientId: string;
}
/** Who a custom invoice is owed by in the books: the store, or the outside client (`client:<id>`). */
export const customInvoiceParty = (inv: Pick<CustomInvoiceLike, 'client' | 'clientId'>) =>
  inv.client.kind === 'store' && inv.client.storeId ? inv.client.storeId : `client:${inv.clientId}`;

/**
 * A paid custom invoice (services beyond the plan): billed to the client (other revenue + tax), then paid. PKR invoices post
 * as they are; USD ones at the PKR rate of the payment day. Card money lands in Stripe first.
 */
export function customInvoiceEntries(inv: CustomInvoiceLike, pkrPerUSD: number | null): EntryDraft[] {
  const toPaisa = (n: number) => (inv.currency === 'PKR' ? paisa(n) : usdPaisa(n, pkrPerUSD ?? 0));
  const gross = toPaisa(inv.total);
  const tax = Math.min(gross, toPaisa(inv.taxAmount ?? 0));
  const date = new Date(inv.paidAt);
  const ref = inv.number || String(inv._id);
  const who = inv.client.company || inv.client.name;
  const party = customInvoiceParty(inv);
  const note = inv.currency === 'USD' ? ` ($${inv.total.toFixed(2)} at ${pkrPerUSD} PKR/USD)` : '';
  const into = inv.paymentMethodType === 'card' ? 'gateway_clearing' : inv.paymentMethodType === 'cash' ? 'cash' : 'bank';
  return [
    draft('service_invoice', String(inv._id), `custom-invoice:${inv._id}`, date, ref, `Services invoice — ${who}${note}`, [
      dr('receivables', gross, 'Billed', party),
      cr('other_revenue', gross - tax),
      cr('sales_tax_payable', tax),
    ]),
    draft('service_payment', String(inv._id), `custom-invoice-paid:${inv._id}`, date, ref, `Payment received — ${who}`, [
      dr(into, gross),
      cr('receivables', gross, 'Paid', party),
    ]),
  ];
}

// ── Partners ─────────────────────────────────────────────────────────────────

export interface PartnerPayoutLike { _id: string; partnerId?: string; amountPKR: number; whtPKR?: number | null; netPKR?: number | null; method?: string | null; reference?: string | null; paidAt: Date | string }
/** A partner payout: the gross commission is the expense, the bank pays the net, the tax withheld is owed to FBR. */
export function partnerPayoutEntry(p: PartnerPayoutLike, partnerName: string): EntryDraft {
  const gross = paisa(p.amountPKR), wht = paisa(p.whtPKR ?? 0);
  const net = p.netPKR != null ? paisa(p.netPKR) : gross - wht;
  return draft('partner_payout', String(p._id), `partner-payout:${p._id}`, new Date(p.paidAt), p.reference || 'Partner payout', `Commission paid — ${partnerName}`, [
    dr('partner_commission', gross),
    cr(accountForMethod(p.method), net),
    cr('wht_payable', wht),
  ]);
}

// ── Payroll ──────────────────────────────────────────────────────────────────

const EARNING_ACCOUNT: Record<string, string> = {
  basic: 'salaries', allowance: 'allowances', commission: 'staff_commission', incentive: 'staff_commission', travel: 'staff_commission', bonus: 'staff_bonus', claim: 'staff_claims',
};
export interface PayLineLike {
  _id: string; adminId: string; snapshot?: { name?: string }; earnings: { category: string; amountPKR: number }[];
  leaveDeductions?: { amountPKR: number }[]; adjustments?: { kind: string; amountPKR: number }[]; recoveries?: { amountPKR: number }[];
  taxPKR: number; eobiEmployeePKR: number; eobiEmployerPKR: number;
  status?: string; paidOn?: string | null; paidMethod?: string | null; paidReference?: string | null;
}

/** An approved month: every cost by kind, and what is now owed to staff, FBR and EOBI. Staff are the party on salaries payable. */
export function payrollApprovalEntry(run: { _id: string; month: string; approvedAt: Date | string }, lines: PayLineLike[]): EntryDraft {
  const out: DraftLine[] = [];
  for (const l of lines) {
    const who = l.snapshot?.name ?? 'Staff';
    const debits: DraftLine[] = [];
    for (const e of l.earnings ?? []) if (e.amountPKR) debits.push(dr(EARNING_ACCOUNT[e.category] ?? 'salaries', paisa(e.amountPKR), who));
    for (const a of l.adjustments ?? []) {
      if (a.kind === 'bonus') debits.push(dr('staff_bonus', paisa(a.amountPKR), who));
      if (a.kind === 'reimbursement') debits.push(dr('staff_claims', paisa(a.amountPKR), who));
    }
    if (l.eobiEmployerPKR) debits.push(dr('eobi_expense', paisa(l.eobiEmployerPKR), who));
    const credits: DraftLine[] = [];
    const leave = (l.leaveDeductions ?? []).reduce((s, d) => s + paisa(d.amountPKR), 0);
    if (leave) credits.push(cr('salaries', leave, `${who} — unpaid leave`));
    const fines = (l.adjustments ?? []).filter((a) => a.kind === 'deduction').reduce((s, a) => s + paisa(a.amountPKR), 0);
    if (fines) credits.push(cr('other_income', fines, `${who} — deductions`));
    if (l.taxPKR) credits.push(cr('salary_tax_payable', paisa(l.taxPKR), who));
    if (l.eobiEmployeePKR || l.eobiEmployerPKR) credits.push(cr('eobi_payable', paisa(l.eobiEmployeePKR) + paisa(l.eobiEmployerPKR), who));
    const rec = (l.recoveries ?? []).reduce((s, r) => s + paisa(r.amountPKR), 0);
    if (rec) credits.push(cr('employee_advances', rec, `${who} — instalment`, l.adminId));
    // What is left is owed to the person (never negative: anything over goes back on their advances).
    const net = debits.reduce((s, d) => s + d.debitMinor, 0) - credits.reduce((s, c) => s + c.creditMinor, 0);
    if (net > 0) credits.push(cr('salaries_payable', net, who, l.adminId));
    if (net < 0) debits.push(dr('employee_advances', -net, `${who} — deductions over pay`, l.adminId));
    out.push(...debits, ...credits);
  }
  return draft('payroll', String(run._id), `payroll:${run._id}`, new Date(run.approvedAt), `Payroll ${run.month}`, `Payroll for ${run.month} (${lines.length} people)`, out);
}

/** One person paid: salaries payable cleared from the bank, wallet or cash. */
export function payrollPaymentEntry(l: PayLineLike & { netPKR: number; month: string }): EntryDraft {
  const amount = paisa(l.netPKR);
  const date = l.paidOn ? new Date(`${l.paidOn}T07:00:00Z`) : new Date();
  return draft('payroll_payment', String(l._id), `payroll-paid:${l._id}`, date, l.paidReference || `Salary ${l.month}`, `Salary paid — ${l.snapshot?.name ?? 'Staff'} (${l.month})`, [
    dr('salaries_payable', amount, '', l.adminId),
    cr(accountForMethod(l.paidMethod), amount),
  ]);
}

export interface AdvanceLike { _id: string; adminId: string; kind: string; amountPKR: number; givenOn: string; note?: string | null }
export function advanceEntry(a: AdvanceLike, name: string): EntryDraft {
  return draft('staff_advance', String(a._id), `advance:${a._id}`, new Date(`${a.givenOn}T07:00:00Z`), a.kind === 'loan' ? 'Staff loan' : 'Salary advance', `${a.kind === 'loan' ? 'Loan' : 'Advance'} to ${name}`, [
    dr('employee_advances', paisa(a.amountPKR), name, a.adminId),
    cr('bank', paisa(a.amountPKR)),
  ]);
}

// ── Finance entries ──────────────────────────────────────────────────────────

export interface ExpenseLike { _id: string; date: string; accountKey: string; amountPKR: number; paidFrom: string; vendor?: string | null; note?: string | null }
export function expenseEntry(e: ExpenseLike): EntryDraft {
  const amount = paisa(e.amountPKR);
  return draft('expense', String(e._id), `expense:${e._id}`, new Date(`${e.date}T07:00:00Z`), e.vendor || 'Expense', e.note || 'Expense', [
    dr(e.accountKey, amount, e.vendor ?? ''),
    cr(e.paidFrom, amount),
  ]);
}

export interface AssetLike {
  _id: string; name: string; purchaseDate: string; costPKR: number; salvagePKR: number; usefulLifeMonths: number; paidFrom: string;
  disposedOn?: string | null; disposalProceedsPKR?: number | null;
}
export function assetPurchaseEntry(a: AssetLike): EntryDraft {
  return draft('asset_purchase', String(a._id), `asset:${a._id}`, new Date(`${a.purchaseDate}T07:00:00Z`), a.name, `Bought ${a.name}`, [
    dr('fixed_assets', paisa(a.costPKR), a.name),
    cr(a.paidFrom, paisa(a.costPKR)),
  ]);
}
/** Straight-line monthly depreciation in paisa; the last month takes the rounding so the total is exact. */
export function depreciationSchedule(a: AssetLike): { month: string; amount: number }[] {
  const base = paisa(a.costPKR) - paisa(a.salvagePKR);
  const n = Math.max(1, Math.round(a.usefulLifeMonths));
  if (base <= 0) return [];
  const each = Math.floor(base / n);
  const out: { month: string; amount: number }[] = [];
  let [y, m] = a.purchaseDate.slice(0, 7).split('-').map(Number);
  for (let i = 0; i < n; i++) {
    out.push({ month: `${y}-${String(m).padStart(2, '0')}`, amount: i === n - 1 ? base - each * (n - 1) : each });
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}
/** Month-end date in Pakistan time. */
export const monthEnd = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 1) - 5 * 3_600_000 - 1000);
};
export function depreciationEntry(a: AssetLike, month: string, amount: number): EntryDraft {
  return draft('depreciation', String(a._id), `depreciation:${a._id}:${month}`, monthEnd(month), a.name, `Depreciation ${month} — ${a.name}`, [
    dr('depreciation', amount, a.name),
    cr('accumulated_depreciation', amount, a.name),
  ]);
}
/** Sold or written off: cost and depreciation leave the books; the difference to the proceeds is a gain or loss. */
export function assetDisposalEntry(a: AssetLike, depreciatedPaisa: number, into: string): EntryDraft {
  const cost = paisa(a.costPKR), proceeds = paisa(a.disposalProceedsPKR ?? 0);
  const gain = proceeds - (cost - depreciatedPaisa);
  return draft('asset_disposal', String(a._id), `asset-disposal:${a._id}`, new Date(`${a.disposedOn}T07:00:00Z`), a.name, `Disposed of ${a.name}`, [
    dr(into, proceeds),
    dr('accumulated_depreciation', depreciatedPaisa),
    cr('fixed_assets', cost),
    gain >= 0 ? cr('other_income', gain, 'Gain on disposal') : dr('other_expenses', -gain, 'Loss on disposal'),
  ]);
}

/** Moving money between our own accounts (e.g. Stripe paying out to the bank), with any charge taken on the way. */
export function transferEntry(t: { _id: string; date: string; from: string; to: string; amountPKR: number; feePKR?: number | null; note?: string | null }): EntryDraft {
  const amount = paisa(t.amountPKR), fee = paisa(t.feePKR ?? 0);
  return draft('transfer', String(t._id), `transfer:${t._id}`, new Date(`${t.date}T07:00:00Z`), 'Transfer', t.note || 'Transfer between accounts', [
    dr(t.to, amount - fee),
    dr('gateway_fees', fee, 'Charges'),
    cr(t.from, amount),
  ]);
}

/** Opening balances on the go-live date: whatever does not net to zero goes to retained earnings. */
export function openingEntry(id: string, date: Date, input: { accountKey: string; debitPKR: number; creditPKR: number }[]): EntryDraft {
  const lines: DraftLine[] = input
    .map((l) => ({ accountKey: l.accountKey, debitMinor: paisa(l.debitPKR), creditMinor: paisa(l.creditPKR), memo: 'Opening balance' }))
    .filter((l) => l.debitMinor || l.creditMinor);
  const diff = lines.reduce((s, l) => s + l.debitMinor - l.creditMinor, 0);
  if (diff) lines.push(diff > 0 ? cr('retained_earnings', diff, 'Balancing figure') : dr('retained_earnings', -diff, 'Balancing figure'));
  return draft('opening', id, `opening:${id}`, date, 'Opening balances', 'Opening balances', lines);
}
