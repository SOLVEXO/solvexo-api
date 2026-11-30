/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { model } from '../sales-ops/sales-ops.fakes.testspec';
import { PayrollService, payActor, type PayActor } from './payroll.service';

const OWNER = 'a00000000000000000000001';
const FIN = 'a00000000000000000000002';
const MGR = 'a00000000000000000000003';
const REP = 'a00000000000000000000004';
const OTHER = 'a00000000000000000000005';

const owner: PayActor = { adminId: OWNER, owner: true, finance: true };
const finance: PayActor = { adminId: FIN, owner: false, finance: true };
const manager: PayActor = { adminId: MGR, owner: false, finance: false };
const rep: PayActor = { adminId: REP, owner: false, finance: false };
const other: PayActor = { adminId: OTHER, owner: false, finance: false };

// Mid-November 2026, Pakistan time.
const NOW = new Date('2026-11-20T07:00:00Z');
const inNov = (day: number) => new Date(Date.UTC(2026, 10, day, 7));

function setup(extra: { invoices?: any[]; subs?: any[]; leads?: any[]; visits?: any[]; rate?: number | null } = {}) {
  const m = {
    admins: model([OWNER, FIN, MGR, REP, OTHER].map((id, i) => ({ _id: id, name: ['Owner', 'Fatima', 'Maryam', 'Rizwan', 'Omar'][i], email: `${i}@x.pk`, status: 'active' }))),
    invoices: model(extra.invoices ?? []),
    subs: model(extra.subs ?? []),
    profiles: model([
      { _id: 'p1', adminId: MGR, active: true, basicSalaryPKR: 120_000, allowances: [], planId: null, managerAdminId: null },
      { _id: 'p2', adminId: REP, active: true, basicSalaryPKR: 50_000, allowances: [{ key: 'petrol', label: 'Petrol', amountPKR: 8_000 }], planId: 'b00000000000000000000001', managerAdminId: MGR, bonusTargetPKR: 0 },
      { _id: 'p3', adminId: OTHER, active: true, basicSalaryPKR: 40_000, allowances: [], planId: null, managerAdminId: null },
    ]),
    plans: model([{
      _id: 'b00000000000000000000001', name: 'Field sales', isDelete: false, performance: null,
      rules: [
        { key: 'visit', type: 'visit', label: 'Per visit', category: 'commission', ratePKR: 150 },
        { key: 'onboard', type: 'onboarding', label: 'Onboarding', category: 'commission', ratePKR: 2_000, percent: 10 },
        { key: 'retainer', type: 'retainer', label: 'Retainer', category: 'commission', ratePKR: 500 },
        { key: 'listings', type: 'manual', label: 'Listings', category: 'incentive', ratePKR: 20, unitLabel: 'listings' },
      ],
    }]),
    settings: model([]),
    entries: model([]),
    scores: model([]),
    claims: model([]),
    leave: model([]),
    visits: model(extra.visits ?? []),
    leads: model(extra.leads ?? []),
    activities: model([]),
    targets: model([]),
  };
  const db: any = { repositories: { adminModel: m.admins, platformPlanInvoiceModel: m.invoices, sellerPlatformSubscriptionModel: m.subs } };
  const fx: any = { getCurrentRate: jest.fn(async () => (extra.rate === null ? null : { ratePerUSD: extra.rate ?? 280 })) };
  const upload: any = { uploadFile: jest.fn(async () => ({ url: 'https://cdn/receipt.jpg' })) };
  const svc = new PayrollService(db, fx, upload, m.profiles as any, m.plans as any, m.settings as any, m.entries as any, m.scores as any, m.claims as any, m.leave as any, m.visits as any, m.leads as any, m.activities as any, m.targets as any);
  svc.now = () => NOW;
  return { svc, m, upload };
}

describe('payActor', () => {
  it('treats the owner and payroll.manage as finance', () => {
    expect(payActor({ userId: OWNER, teamAdmin: false })).toEqual({ adminId: OWNER, owner: true, finance: true });
    expect(payActor({ userId: FIN, teamAdmin: true, permissions: ['payroll.manage'] }).finance).toBe(true);
    expect(payActor({ userId: REP, teamAdmin: true, permissions: ['sales.access'] }).finance).toBe(false);
  });
});

describe('PayrollService access', () => {
  it('lets a person see their own pay but not a colleague’s', async () => {
    const { svc } = setup();
    await expect(svc.earnings(rep, REP, '2026-11')).resolves.toMatchObject({ success: true });
    await expect(svc.earnings(rep, OTHER, '2026-11')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.getProfile(rep, MGR)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('shows a manager their team’s incentives only, never salary or bank details', async () => {
    const { svc } = setup();
    const e = (await svc.earnings(manager, REP, '2026-11')).data;
    expect(e.earnings.some((l) => l.category === 'basic' || l.category === 'allowance')).toBe(false);
    const p: any = (await svc.getProfile(manager, REP)).data;
    expect(p.basicSalaryPKR).toBeUndefined();
    expect(p.accountNumber).toBeUndefined();
    const staff: any[] = (await svc.staff(manager)).data;
    expect(staff.map((s) => s.adminId)).toEqual([REP]);
    expect(staff[0].basicSalaryPKR).toBeUndefined();
    await expect(svc.staff(other)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('gives finance everyone, with pay', async () => {
    const { svc } = setup();
    const staff: any[] = (await svc.staff(finance)).data;
    expect(staff).toHaveLength(5);
    expect(staff.find((s) => s.adminId === REP)).toMatchObject({ basicSalaryPKR: 50_000, allowancesPKR: 8_000, managerName: 'Maryam', planName: 'Field sales' });
  });

  it('only lets finance change pay profiles and plans', async () => {
    const { svc } = setup();
    await expect(svc.saveProfile(manager, REP, { basicSalaryPKR: 1 })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.savePlan(manager, null, { name: 'x', rules: [] })).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('PayrollService profiles and plans', () => {
  it('keeps a salary history and checks the manager and plan', async () => {
    const { svc, m } = setup();
    await svc.saveProfile(finance, OTHER, { basicSalaryPKR: 45_000, changeNote: 'Annual raise', cnic: '3520212345671', managerAdminId: MGR });
    const p: any = m.profiles.rows.find((r) => r.adminId === OTHER);
    expect(p.basicSalaryPKR).toBe(45_000);
    expect(p.cnic).toBe('35202-1234567-1');
    expect(p.salaryHistory).toHaveLength(1);
    expect(p.salaryHistory[0]).toMatchObject({ basicSalaryPKR: 45_000, note: 'Annual raise', byAdminId: FIN });
    await svc.saveProfile(finance, OTHER, { designation: 'Support lead' });
    expect(p.salaryHistory).toHaveLength(1);
    await expect(svc.saveProfile(finance, OTHER, { managerAdminId: OTHER })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.saveProfile(finance, OTHER, { planId: 'b00000000000000000000009' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.saveProfile(finance, OTHER, { joinDate: '2026-05-01', exitDate: '2026-04-01' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('gives rules unique keys and refuses to delete a plan in use', async () => {
    const { svc, m } = setup();
    const r: any = await svc.savePlan(finance, null, {
      name: 'Support', rules: [
        { type: 'manual', label: 'Tickets', category: 'incentive', ratePKR: 50, unitLabel: 'tickets' },
        { type: 'manual', label: 'Tickets', category: 'incentive', ratePKR: 10 },
      ],
    });
    expect(r.data.rules.map((x: any) => x.key)).toEqual(['tickets', 'tickets_2']);
    expect(r.data.rules[1].unitLabel).toBe('units');
    await expect(svc.deletePlan(finance, 'b00000000000000000000001')).rejects.toThrow(/1 person is on this plan/);
    await svc.deletePlan(finance, r.data._id);
    expect(m.plans.rows.find((p) => String(p._id) === r.data._id)?.isDelete).toBe(true);
  });
});

describe('PayrollService counts, claims and approvals', () => {
  it('approves a manager’s count at once and keeps a person’s own count pending', async () => {
    const { svc, m } = setup();
    await svc.addEntry(manager, { adminId: REP, month: '2026-11', ruleKey: 'listings', units: 100 });
    await svc.addEntry(rep, { adminId: REP, month: '2026-11', ruleKey: 'listings', units: 50 });
    expect(m.entries.rows.map((e) => e.status)).toEqual(['approved', 'pending']);
    await expect(svc.addEntry(rep, { adminId: REP, month: '2026-11', ruleKey: 'nope', units: 1 })).rejects.toThrow(/not part of/);
    await expect(svc.addEntry(manager, { adminId: REP, month: '2026-12', ruleKey: 'listings', units: 1 })).rejects.toThrow(/this month or earlier/);
    await expect(svc.addEntry(other, { adminId: REP, month: '2026-11', ruleKey: 'listings', units: 1 })).rejects.toBeInstanceOf(ForbiddenException);
    const e = (await svc.earnings(rep, REP, '2026-11')).data;
    expect(e.earnings.find((l) => l.code === 'rule:listings')?.amountPKR).toBe(2_000);
    await svc.decideEntry(manager, String(m.entries.rows[1]._id), { status: 'approved' });
    expect((await svc.earnings(rep, REP, '2026-11')).data.earnings.find((l) => l.code === 'rule:listings')?.amountPKR).toBe(3_000);
  });

  it('never lets someone approve their own claim, and pays an approved one that month', async () => {
    const { svc, m, upload } = setup();
    const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString('base64');
    await svc.addClaim(rep, { date: '2026-11-18', category: 'petrol', amountPKR: 1_250, note: 'Gulberg visits', receipt: png });
    expect(upload.uploadFile).toHaveBeenCalled();
    const id = String(m.claims.rows[0]._id);
    await expect(svc.decideClaim(rep, id, { status: 'approved' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.addClaim(rep, { date: '2026-11-25', category: 'petrol', amountPKR: 10 })).rejects.toThrow(/future/);
    await svc.decideClaim(manager, id, { status: 'approved' });
    expect(m.claims.rows[0]).toMatchObject({ status: 'approved', payMonth: '2026-11', decidedByAdminId: MGR });
    const e = (await svc.earnings(rep, REP, '2026-11')).data;
    expect(e.earnings.find((l) => l.category === 'claim')).toMatchObject({ amountPKR: 1_250, detail: 'Gulberg visits' });
    await expect(svc.decideClaim(manager, id, { status: 'rejected' })).rejects.toThrow(/already decided/);
  });
});

describe('PayrollService automatic counts', () => {
  it('counts visits, first payments in the month and paying stores of the rep’s leads', async () => {
    const { svc } = setup({
      visits: [
        { adminId: REP, isDelete: false, visitedAt: inNov(3) },
        { adminId: REP, isDelete: false, visitedAt: inNov(10) },
        { adminId: REP, isDelete: true, visitedAt: inNov(11) },
        { adminId: OTHER, isDelete: false, visitedAt: inNov(11) },
      ],
      leads: [
        { ownerAdminId: REP, isDelete: false, storeId: 's1' },
        { ownerAdminId: REP, isDelete: false, storeId: 's2' },
        { ownerAdminId: OTHER, isDelete: false, storeId: 's3' },
      ],
      invoices: [
        // s1 first paid in October: no onboarding now, but it paid again in November (retainer).
        { storeId: 's1', status: 'paid', amountUSD: 10, paidAt: new Date('2026-10-05T07:00:00Z') },
        { storeId: 's1', status: 'paid', amountUSD: 10, paidAt: inNov(5) },
        // s2 first paid in November.
        { storeId: 's2', status: 'paid', amountUSD: 20, paidAt: inNov(12) },
        { storeId: 's3', status: 'paid', amountUSD: 99, paidAt: inNov(12) },
      ],
    });
    const e = (await svc.earnings(finance, REP, '2026-11')).data;
    const get = (c: string) => e.earnings.find((l) => l.code === c)!;
    expect(get('rule:visit')).toMatchObject({ amountPKR: 300, detail: '2 visits × Rs 150' });
    expect(get('rule:onboard').amountPKR).toBe(2_000 + 560); // 10% of $20 × 280
    expect(get('rule:retainer')).toMatchObject({ amountPKR: 1_000, detail: '2 paying stores × Rs 500' });
    expect(get('basic').amountPKR).toBe(50_000);
  });

  it('says so when there is no PKR rate for the % part', async () => {
    const { svc } = setup({
      rate: null,
      leads: [{ ownerAdminId: REP, isDelete: false, storeId: 's2' }],
      invoices: [{ storeId: 's2', status: 'paid', amountUSD: 20, paidAt: inNov(12) }],
    });
    const e = (await svc.earnings(finance, REP, '2026-11')).data;
    expect(e.earnings.find((l) => l.code === 'rule:onboard')?.amountPKR).toBe(2_000);
    expect(e.notes.join(' ')).toMatch(/exchange rate/);
  });
});

describe('PayrollService leave', () => {
  it('limits paid leave to the balance and deducts unpaid leave', async () => {
    const { svc, m } = setup();
    await svc.saveSettings(finance, { leaveTypes: [{ key: 'casual', label: 'Casual leave', daysPerYear: 3, paid: true }, { key: 'unpaid', label: 'Unpaid leave', daysPerYear: null, paid: false }] });
    await svc.requestLeave(rep, { typeKey: 'casual', from: '2026-11-02', to: '2026-11-03' });
    await expect(svc.requestLeave(rep, { typeKey: 'casual', from: '2026-11-09', to: '2026-11-10' })).rejects.toThrow(/Only 1 day of casual leave left/);
    await expect(svc.requestLeave(rep, { typeKey: 'casual', from: '2026-11-03', to: '2026-11-03' })).rejects.toThrow(/already leave/);
    await expect(svc.requestLeave(rep, { typeKey: 'casual', from: '2026-11-08', to: '2026-11-08' })).rejects.toThrow(/only days off/);
    const bal: any = (await svc.balances(rep, REP)).data;
    expect(bal.types[0]).toMatchObject({ used: 0, pending: 2, remaining: 1 });

    // Recorded by the manager: approved straight away, and the two unpaid days come off the pay.
    await svc.requestLeave(manager, { adminId: REP, typeKey: 'unpaid', from: '2026-11-16', to: '2026-11-17' });
    expect(m.leave.rows[1].status).toBe('approved');
    const e = (await svc.earnings(rep, REP, '2026-11')).data;
    expect(e.deductions[0]).toMatchObject({ code: 'unpaid_leave', amountPKR: Math.round((58_000 / 30) * 2) });

    await expect(svc.decideLeave(rep, String(m.leave.rows[0]._id), { status: 'approved' })).rejects.toBeInstanceOf(ForbiddenException);
    await svc.decideLeave(manager, String(m.leave.rows[0]._id), { status: 'approved' });
    expect(m.leave.rows[0].status).toBe('approved');
    await expect(svc.cancelLeave(rep, String(m.leave.rows[0]._id))).rejects.toThrow(/started/);
  });

  it('lets a half day count as half', async () => {
    const { svc, m } = setup();
    await svc.requestLeave(rep, { typeKey: 'sick', from: '2026-11-24', to: '2026-11-24', halfDay: true });
    expect(m.leave.rows[0].days).toBe(0.5);
  });
});

describe('PayrollService team and me', () => {
  it('summarises the month for finance and a person’s own page', async () => {
    const { svc } = setup();
    const t: any = (await svc.team(owner, '2026-11')).data;
    expect(t.rows.map((r: any) => r.name)).toEqual(['Maryam', 'Omar', 'Rizwan']);
    expect(t.rows.find((r: any) => r.name === 'Rizwan')).toMatchObject({ fixedPKR: 58_000, netPKR: 58_000 });
    const me: any = (await svc.me(rep)).data;
    expect(me.profile.basicSalaryPKR).toBe(50_000);
    expect(me.profile.notes).toBeUndefined();
    expect(me.isManager).toBe(false);
    expect((await svc.me(manager)).data.isManager).toBe(true);
  });
});
