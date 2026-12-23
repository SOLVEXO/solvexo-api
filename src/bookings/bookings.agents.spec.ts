/* eslint-disable prettier/prettier */
import { BookingAgentsService } from './booking-agents.service';
import { agentCommission, isValidAgentCode, normalizeAgentCode, suggestAgentCode } from './utils/agent-code.util';

const chain = (rows: any) => { const c: any = { select: () => c, sort: () => c, limit: () => c, lean: async () => rows, then: (res: any) => Promise.resolve(rows).then(res) }; return c; };

describe('agent codes', () => {
  it('normalises to upper-case letters and digits', () => {
    expect(normalizeAgentCode(' ali-travel 7 ')).toBe('ALITRAVEL7');
    expect(normalizeAgentCode(null)).toBe('');
  });
  it('needs 4 to 16 characters', () => {
    expect(isValidAgentCode('ABC')).toBe(false);
    expect(isValidAgentCode('ABCD')).toBe(true);
    expect(isValidAgentCode('A'.repeat(17))).toBe(false);
  });
  it('suggests a valid code from the name', () => {
    const c = suggestAgentCode('Ali Travel', () => 0);
    expect(isValidAgentCode(c)).toBe(true);
    expect(c.startsWith('ALITR')).toBe(true);
  });
  it('commission rounds to cents', () => {
    expect(agentCommission(1000, 10)).toBe(100);
    expect(agentCommission(33.33, 15)).toBe(5);
    expect(agentCommission(0, 10)).toBe(0);
  });
});

function make(rows: any[], agents: any[], found: any = null) {
  const db: any = { repositories: {
    storeModel: { findOne: () => chain({ _id: 's1', sellerId: 'sel' }), findById: () => chain({ _id: 's1', sellerId: 'sel' }) },
    bookingModel: { find: () => chain(rows), updateMany: jest.fn(async () => ({ modifiedCount: 2 })) },
  } };
  const agentModel: any = { findOne: () => chain(found), find: () => chain(agents) };
  const svc: any = new (BookingAgentsService as any)(db, agentModel);
  return { svc, db };
}

describe('resolveCode', () => {
  it('returns null for an empty box', async () => {
    const { svc } = make([], []);
    expect(await svc.resolveCode('s1', '')).toBeNull();
  });
  it('finds the agent and snapshots the rate', async () => {
    const { svc } = make([], [], { _id: 'a1', code: 'ALI123', commissionPercent: 12 });
    expect(await svc.resolveCode('s1', 'ali-123')).toEqual({ agentId: 'a1', agentCode: 'ALI123', agentCommissionPercent: 12 });
  });
  it('refuses a wrong code', async () => {
    const { svc } = make([], [], null);
    await expect(svc.resolveCode('s1', 'NOPE99')).rejects.toThrow('not valid');
  });
});

describe('agent report', () => {
  it('counts commission on completed bookings with the rate they were made with', async () => {
    const d = new Date();
    const rows = [
      { agentId: 'a1', agentCommissionPercent: 10, status: 'completed', price: 1000, agentPaidAt: null },
      { agentId: 'a1', agentCommissionPercent: 20, status: 'completed', price: 500, agentPaidAt: d },
      { agentId: 'a1', agentCommissionPercent: 10, status: 'confirmed', price: 800, agentPaidAt: null },
      { agentId: 'a1', agentCommissionPercent: 10, status: 'cancelled_by_buyer', price: 900, agentPaidAt: null },
    ];
    const { svc } = make(rows, [{ _id: 'a1', name: 'Ali', code: 'ALI123' }]);
    const r = await svc.report('sel', 's1', {});
    const a = r.data.agents[0];
    expect(a.bookings).toBe(3);
    expect(a.completedValue).toBe(1500);
    expect(a.commission).toBe(200);
    expect(a.paid).toBe(100);
    expect(a.owed).toBe(100);
  });
  it('marks only completed, unpaid bookings of that agent as paid', async () => {
    const { svc, db } = make([], [], { _id: 'a1' });
    const r = await svc.markPaid('sel', 's1', 'a1', { to: '2026-12-31' });
    const filter = db.repositories.bookingModel.updateMany.mock.calls[0][0];
    expect(filter.status).toBe('completed');
    expect(filter.agentPaidAt).toBe(null);
    expect(filter.agentId).toBe('a1');
    expect(r.data.marked).toBe(2);
  });
});
