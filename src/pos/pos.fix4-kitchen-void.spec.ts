/* eslint-disable prettier/prettier */
import { PosStoreSettingsService } from './pos-store-settings.service';

describe('FIX-4 kitchen void audit', () => {
  const make = (verify: (t?: string) => any) => {
    const audits: any[] = [];
    const r = { posAuditLogModel: { create: async (x: any) => { audits.push(...x); } } };
    const pos = { verifyStoreOwnership: async () => ({}), verifyEmployeeToken: async (t?: string) => verify(t) };
    const svc = new PosStoreSettingsService({ repositories: r } as any, pos as any, {} as any);
    return { svc, audits };
  };
  const req = { user: { userId: 'u1' } } as any;
  const body = { ticketId: 'T1', item: 'Biryani', qty: 2, reasonCode: 'customer_changed_mind', reason: 'left', table: 'T4', station: 'Grill' };

  it('records who approved it, why, what and where', async () => {
    const { svc, audits } = make((t) => (t === 'mgr' ? { employeeId: 'm1', role: 'manager' } : t === 'cash' ? { employeeId: 'c1', role: 'cashier' } : null));
    const r = await svc.kitchenVoid(req, 'st1', body, { employee: 'cash', approver: 'mgr' });
    expect(r.data.recorded).toBe(true);
    expect(audits[0]).toMatchObject({ action: 'restaurant_kitchen_void', employeeId: 'm1', targetId: 'T1' });
    expect(audits[0].metadata).toMatchObject({ item: 'Biryani', qty: 2, reasonCode: 'customer_changed_mind', approvedBy: 'm1', requestedBy: 'c1', table: 'T4', station: 'Grill' });
  });
  it('refuses without a manager approval (a cashier token is not enough, and nothing is written)', async () => {
    const { svc, audits } = make((t) => (t === 'cash' ? { employeeId: 'c1', role: 'cashier' } : null));
    await expect(svc.kitchenVoid(req, 'st1', body, { employee: 'cash', approver: 'cash' })).rejects.toMatchObject({ response: { code: 'APPROVAL_REQUIRED' } });
    await expect(svc.kitchenVoid(req, 'st1', body, { employee: 'cash' })).rejects.toMatchObject({ response: { code: 'APPROVAL_REQUIRED' } });
    expect(audits).toHaveLength(0);
  });
  it('requires a reason and a sensible quantity', async () => {
    const { svc } = make(() => ({ employeeId: 'm1', role: 'manager' }));
    await expect(svc.kitchenVoid(req, 'st1', { ...body, reasonCode: '' }, { approver: 'mgr' })).rejects.toMatchObject({ response: { code: 'REASON_REQUIRED' } });
    await expect(svc.kitchenVoid(req, 'st1', { ...body, qty: 0 }, { approver: 'mgr' })).rejects.toMatchObject({ response: { code: 'VOID_INVALID' } });
  });
});
