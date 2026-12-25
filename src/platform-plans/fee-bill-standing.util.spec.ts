import { FakeModel } from '../digital-access/testing/fake-db.kit-spec';
import { dueReminderDay, hasOverdueFeeBill, FEE_BILL_GATEWAY_BLOCK_DAYS } from './fee-bill-standing.util';

const DAY = 86_400_000;
const NOW = new Date('2026-12-26T09:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

describe('hasOverdueFeeBill', () => {
  function model(rows: any[]) {
    const m = new FakeModel({ isDelete: false });
    rows.forEach((r) => m.rows.push({ isDelete: false, ...r }));
    return m;
  }

  it('is false when the store has no bill', async () => {
    expect(await hasOverdueFeeBill(model([]), 's1', NOW)).toBe(false);
  });

  it('is false for an unpaid bill younger than the limit', async () => {
    const m = model([{ _id: 'b', storeId: 's1', status: 'awaiting_payment', createdAt: ago(FEE_BILL_GATEWAY_BLOCK_DAYS - 1) }]);
    expect(await hasOverdueFeeBill(m, 's1', NOW)).toBe(false);
  });

  it('is true for an unpaid bill older than the limit (waiting for a payment or a failed card)', async () => {
    const a = model([{ _id: 'b', storeId: 's1', status: 'awaiting_payment', createdAt: ago(FEE_BILL_GATEWAY_BLOCK_DAYS + 1) }]);
    const b = model([{ _id: 'b', storeId: 's1', status: 'payment_failed', createdAt: ago(FEE_BILL_GATEWAY_BLOCK_DAYS + 1) }]);
    expect(await hasOverdueFeeBill(a, 's1', NOW)).toBe(true);
    expect(await hasOverdueFeeBill(b, 's1', NOW)).toBe(true);
  });

  it('is false once the old bill is paid (the gateways come back)', async () => {
    const m = model([{ _id: 'b', storeId: 's1', status: 'paid', createdAt: ago(60) }]);
    expect(await hasOverdueFeeBill(m, 's1', NOW)).toBe(false);
  });

  it('ignores a "failed" bill (its fee rows were put back and are billed again) and deleted bills', async () => {
    const m = model([
      { _id: 'a', storeId: 's1', status: 'failed', createdAt: ago(90) },
      { _id: 'b', storeId: 's1', status: 'awaiting_payment', createdAt: ago(90), isDelete: true },
    ]);
    expect(await hasOverdueFeeBill(m, 's1', NOW)).toBe(false);
  });

  it('only looks at this store', async () => {
    const m = model([{ _id: 'b', storeId: 's2', status: 'awaiting_payment', createdAt: ago(90) }]);
    expect(await hasOverdueFeeBill(m, 's1', NOW)).toBe(false);
  });

  it('is false when there is no model or no store id (never blocks by accident)', async () => {
    expect(await hasOverdueFeeBill(undefined, 's1', NOW)).toBe(false);
    expect(await hasOverdueFeeBill(model([]), '', NOW)).toBe(false);
  });
});

describe('dueReminderDay', () => {
  it('sends nothing before day 7', () => {
    expect(dueReminderDay(ago(6), [], NOW)).toBe(null);
  });
  it('day 7, then 14, then 30', () => {
    expect(dueReminderDay(ago(7), [], NOW)).toBe(7);
    expect(dueReminderDay(ago(14), [7], NOW)).toBe(14);
    expect(dueReminderDay(ago(30), [7, 14], NOW)).toBe(30);
  });
  it('never repeats a reminder that was sent', () => {
    expect(dueReminderDay(ago(10), [7], NOW)).toBe(null);
    expect(dueReminderDay(ago(40), [7, 14, 30], NOW)).toBe(null);
  });
  it('a missed run sends only the latest reminder that is due, not three at once', () => {
    expect(dueReminderDay(ago(31), [], NOW)).toBe(30);
  });
});
