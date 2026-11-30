/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { model } from '../sales-ops/sales-ops.fakes.testspec';
import { PayrollService, type PayActor } from './payroll.service';
import { PayrollRunService } from './payroll-run.service';
import { pdfSafe } from './payslip-pdf.util';

const OWNER = 'a00000000000000000000001';
const FIN = 'a00000000000000000000002';
const MGR = 'a00000000000000000000003';
const REP = 'a00000000000000000000004';
const owner: PayActor = { adminId: OWNER, owner: true, finance: true };
const finance: PayActor = { adminId: FIN, owner: false, finance: true };
const manager: PayActor = { adminId: MGR, owner: false, finance: false };
const rep: PayActor = { adminId: REP, owner: false, finance: false };
const NOW = new Date('2026-11-28T07:00:00Z');

function setup() {
  const m = {
    admins: model([OWNER, FIN, MGR, REP].map((id, i) => ({ _id: id, name: ['Owner', 'Fatima', 'Maryam', 'Rizwan'][i], email: `${i}@x.pk`, status: 'active' }))),
    profiles: model([
      { _id: 'p1', adminId: MGR, active: true, basicSalaryPKR: 150_000, allowances: [], planId: null, managerAdminId: null, eobi: true, designation: 'Sales manager', cnic: '35202-1234567-1', payMethod: 'bank', bankName: 'Meezan', accountTitle: 'Maryam', accountNumber: 'PK00MEZN0001234567890' },
      { _id: 'p2', adminId: REP, active: true, basicSalaryPKR: 50_000, allowances: [{ key: 'petrol', label: 'Petrol', amountPKR: 8_000 }], planId: null, managerAdminId: MGR, eobi: false, designation: 'Field rep', payMethod: 'jazzcash', accountNumber: '03001234567' },
      { _id: 'p3', adminId: FIN, active: true, basicSalaryPKR: 90_000, allowances: [], planId: null, managerAdminId: null, joinDate: '2026-12-01' },
    ]),
    plans: model([]), settings: model([]), entries: model([]), scores: model([]),
    claims: model([{ _id: 'c00000000000000000000001', adminId: REP, status: 'approved', payMonth: '2026-11', isDelete: false, category: 'petrol', amountPKR: 1_200, note: 'Visits' }]),
    leave: model([]), visits: model([]), leads: model([]), activities: model([]), targets: model([]),
    runs: model([]), lines: model([]), advances: model([]),
  };
  const db: any = { repositories: { adminModel: m.admins, platformPlanInvoiceModel: model([]), sellerPlatformSubscriptionModel: model([]) } };
  const payroll = new PayrollService(db, { getCurrentRate: jest.fn() } as any, { uploadFile: jest.fn() } as any, m.profiles as any, m.plans as any, m.settings as any, m.entries as any, m.scores as any, m.claims as any, m.leave as any, m.visits as any, m.leads as any, m.activities as any, m.targets as any, m.runs as any);
  payroll.now = () => NOW;
  const runs = new PayrollRunService(db, payroll, m.runs as any, m.lines as any, m.advances as any, m.profiles as any, m.claims as any);
  runs.now = () => NOW;
  return { payroll, runs, m };
}
const lineOf = (m: ReturnType<typeof setup>['m'], adminId: string) => m.lines.rows.find((l) => l.adminId === adminId)!;

describe('PayrollRunService', () => {
  it('builds a draft for everyone on payroll that month, with tax, EOBI and claims', async () => {
    const { runs, m } = setup();
    const r: any = (await runs.create(finance, '2026-11')).data;
    expect(r.run.status).toBe('draft');
    expect(m.lines.rows.map((l) => l.adminId).sort()).toEqual([MGR, REP].sort()); // Fatima joins in December
    const mgr = lineOf(m, MGR);
    // 150,000 × 12 = 1.8m → 6,000 + 11% × 600,000 = 72,000 a year → 6,000 a month.
    expect(mgr.taxPKR).toBe(6_000);
    expect(mgr.eobiEmployeePKR).toBe(370);
    expect(mgr.netPKR).toBe(150_000 - 6_000 - 370);
    const repLine = lineOf(m, REP);
    expect(repLine.grossPKR).toBe(59_200);
    expect(repLine.taxPKR).toBe(Math.round(((58_000 * 12 - 600_000) * 0.01) / 12));
    expect(repLine.claimIds).toEqual(['c00000000000000000000001']);
    expect(m.runs.rows[0].totals).toMatchObject({ people: 2, unpaid: 2 });
    await expect(runs.create(finance, '2026-11')).rejects.toThrow(/already a payroll run/);
    await expect(runs.create(finance, '2026-12')).rejects.toThrow(/this month or an earlier/);
    await expect(runs.create(manager, '2026-10')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('lets a manager add a bonus for their team only, and shows them incentives only', async () => {
    const { runs, m } = setup();
    const id = String((await runs.create(finance, '2026-11')).data.run._id);
    const repId = String(lineOf(m, REP)._id), mgrId = String(lineOf(m, MGR)._id);
    await runs.addAdjustment(manager, id, repId, { kind: 'bonus', label: 'Top seller', amountPKR: 5_000 });
    expect(lineOf(m, REP).grossPKR).toBe(64_200);
    await expect(runs.addAdjustment(manager, id, repId, { kind: 'deduction', label: 'Fine', amountPKR: 500 })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runs.addAdjustment(manager, id, mgrId, { kind: 'bonus', label: 'Me', amountPKR: 500 })).rejects.toBeInstanceOf(ForbiddenException);
    const view: any = (await runs.get(manager, id)).data;
    expect(view.view).toBe('manager');
    expect(view.lines).toHaveLength(1);
    expect(view.lines[0].grossPKR).toBeUndefined();
    expect(view.lines[0].incentivesPKR).toBe(1_200 + 5_000);
    expect(view.run.totals).toBeNull();
    await expect(runs.get(rep, id)).rejects.toBeInstanceOf(ForbiddenException);
    // Recalculating keeps the bonus.
    await runs.recalculate(finance, id);
    expect(lineOf(m, REP).adjustments).toHaveLength(1);
    const adjId = String(lineOf(m, REP).adjustments[0]._id);
    await runs.removeAdjustment(finance, id, repId, adjId);
    expect(lineOf(m, REP).grossPKR).toBe(59_200);
  });

  it('needs confirmed tax slabs to send for approval, and only the owner approves', async () => {
    const { runs, payroll, m } = setup();
    const id = String((await runs.create(finance, '2026-11')).data.run._id);
    await expect(runs.submit(finance, id)).rejects.toThrow(/Confirm the tax slabs/);
    await payroll.saveSettings(finance, { confirmTax: true });
    await runs.submit(finance, id);
    expect(m.runs.rows[0].status).toBe('pending_approval');
    await expect(runs.addAdjustment(finance, id, String(lineOf(m, REP)._id), { kind: 'bonus', label: 'Late', amountPKR: 1 })).rejects.toThrow(/no longer a draft/);
    await expect(runs.approve(finance, id)).rejects.toBeInstanceOf(ForbiddenException);
    await runs.sendBack(owner, id, { note: 'Check Rizwan’s petrol' });
    expect(m.runs.rows[0]).toMatchObject({ status: 'draft', returnNote: 'Check Rizwan’s petrol' });
    // A changed scale has to be confirmed again.
    await payroll.saveSettings(finance, { eobiEmployeePKR: 400 });
    await expect(runs.submit(finance, id)).rejects.toThrow(/Confirm the tax slabs/);
  });

  it('on approval takes advance instalments, settles claims, locks the month, then pays', async () => {
    const { runs, payroll, m } = setup();
    await runs.addAdvance(finance, { adminId: REP, kind: 'advance', amountPKR: 20_000, installmentPKR: 5_000, givenOn: '2026-11-02' });
    await expect(runs.addAdvance(finance, { adminId: REP, kind: 'loan', amountPKR: 1_000, installmentPKR: 2_000, givenOn: '2026-11-02' })).rejects.toThrow(/instalment is more/);
    const id = String((await runs.create(finance, '2026-11')).data.run._id);
    expect(lineOf(m, REP).recoveries).toEqual([expect.objectContaining({ amountPKR: 5_000, label: 'Advance recovery' })]);
    await payroll.saveSettings(finance, { confirmTax: true });
    await runs.submit(finance, id);
    await runs.approve(owner, id);
    expect(m.runs.rows[0].status).toBe('approved');
    expect(m.advances.rows[0]).toMatchObject({ recoveredPKR: 5_000, status: 'active' });
    expect(m.claims.rows[0].paidRunId).toBe(id);

    // November is locked: new counts are refused, and a claim approved now is paid in December.
    expect(await payroll.monthLocked('2026-11')).toBe(true);
    await m.claims.create({ adminId: REP, status: 'pending', date: '2026-11-27', category: 'travel', amountPKR: 300, isDelete: false });
    await payroll.decideClaim(manager, String(m.claims.rows[1]._id), { status: 'approved' });
    expect(m.claims.rows[1].payMonth).toBe('2026-12');

    // Payslips are visible to their owner once approved.
    expect((await runs.myPayslips(rep)).data).toHaveLength(1);
    const repLineId = String(lineOf(m, REP)._id);
    await expect(runs.payslip(manager, repLineId)).rejects.toBeInstanceOf(ForbiddenException);
    const pdf = await runs.payslipPdf(rep, repLineId);
    expect(pdf.buffer.subarray(0, 4).toString()).toBe('%PDF');
    expect(pdf.filename).toBe('payslip-2026-11-rizwan.pdf');

    await expect(runs.markPaid(manager, id, { lineIds: [repLineId], paidOn: '2026-11-30', method: 'jazzcash' })).rejects.toBeInstanceOf(ForbiddenException);
    await runs.markPaid(finance, id, { lineIds: [repLineId], paidOn: '2026-11-30', method: 'jazzcash', reference: 'TX123' });
    expect(m.runs.rows[0].status).toBe('approved');
    await runs.markPaid(finance, id, { lineIds: [String(lineOf(m, MGR)._id)], paidOn: '2026-11-30', method: 'bank' });
    expect(m.runs.rows[0].status).toBe('paid');
    expect(lineOf(m, REP)).toMatchObject({ status: 'paid', paidReference: 'TX123', paidMethod: 'jazzcash' });

    const csv = await runs.exportCsv(finance, id);
    expect(csv.filename).toBe('payroll-2026-11.csv');
    expect(csv.csv).toContain('"Rizwan"');
    expect(csv.csv).toContain('"TX123"');
  });

  it('keeps a payslip hidden from its owner until approval', async () => {
    const { runs, m } = setup();
    await runs.create(finance, '2026-11');
    await expect(runs.payslip(rep, String(lineOf(m, REP)._id))).rejects.toThrow(/once payroll is approved/);
    expect((await runs.myPayslips(rep)).data).toEqual([]);
  });

  it('refuses a draft-only action on approved payroll', async () => {
    const { runs, payroll } = setup();
    const id = String((await runs.create(finance, '2026-11')).data.run._id);
    await payroll.saveSettings(finance, { confirmTax: true });
    await runs.submit(finance, id);
    await runs.approve(owner, id);
    await expect(runs.recalculate(finance, id)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('writes only what the PDF fonts can draw', () => {
    expect(pdfSafe('24 visits × Rs 150 – done’s')).toBe("24 visits x Rs 150 - done's");
    expect(pdfSafe('Ali علی')).toBe('Ali');
  });
});
