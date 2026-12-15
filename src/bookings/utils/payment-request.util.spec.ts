/* eslint-disable prettier/prettier */
import {
  advanceAmount, balanceDueInstant, balanceReminderDue, buildPaymentRequest, canApprove, canReject, canSubmitProof,
  holdExpiryFrom, isOverdue, settleTotals, usesAdvance,
} from './payment-request.util';

const HOUR = 3_600_000;
const DAY = 86_400_000;

describe('usesAdvance', () => {
  it('only a pay-later service with a deposit, a price and no package', () => {
    expect(usesAdvance({ paymentMode: 'pay_later', depositPercent: 30 }, 100)).toBe(true);
    expect(usesAdvance({ paymentMode: 'online', depositPercent: 30 }, 100)).toBe(false); // card deposit is a different path
    expect(usesAdvance({ paymentMode: 'pay_later', depositPercent: 0 }, 100)).toBe(false);
    expect(usesAdvance({ paymentMode: 'pay_later', depositPercent: 30 }, 0)).toBe(false); // free booking
    expect(usesAdvance({ paymentMode: 'pay_later', depositPercent: 30 }, 100, true)).toBe(false); // package session
    expect(usesAdvance(null, 100)).toBe(false);
  });
});

describe('advanceAmount', () => {
  it('is a percent of the price, rounded to cents', () => {
    expect(advanceAmount(200, 30)).toBe(60);
    expect(advanceAmount(99.99, 33)).toBe(33);
    expect(advanceAmount(10.05, 50)).toBe(5.03);
  });
  it('holds the percent to 0-90 and ignores junk', () => {
    expect(advanceAmount(100, 150)).toBe(90);
    expect(advanceAmount(100, -5)).toBe(0);
    expect(advanceAmount(100, NaN)).toBe(0);
    expect(advanceAmount(-100, 30)).toBe(0);
  });
});

describe('holdExpiryFrom', () => {
  const now = new Date('2026-12-14T10:00:00.000Z');
  it('adds the hours, defaulting to 24', () => {
    expect(holdExpiryFrom(now, 12).getTime() - now.getTime()).toBe(12 * HOUR);
    expect(holdExpiryFrom(now, undefined).getTime() - now.getTime()).toBe(24 * HOUR);
    expect(holdExpiryFrom(now, 'x').getTime() - now.getTime()).toBe(24 * HOUR);
  });
  it('holds the hours to 1-168', () => {
    expect(holdExpiryFrom(now, 0.2).getTime() - now.getTime()).toBe(1 * HOUR);
    expect(holdExpiryFrom(now, 9999).getTime() - now.getTime()).toBe(168 * HOUR);
  });
});

describe('balanceDueInstant', () => {
  const start = new Date('2026-12-20T09:00:00.000Z');
  it('0 days means at the appointment: no schedule', () => {
    expect(balanceDueInstant(start, 0)).toBe(null);
    expect(balanceDueInstant(start, undefined)).toBe(null);
    expect(balanceDueInstant(start, -3)).toBe(null);
  });
  it('counts whole days back from the start, at most 60', () => {
    expect(balanceDueInstant(start, 7)?.toISOString()).toBe('2026-12-13T09:00:00.000Z');
    expect(start.getTime() - (balanceDueInstant(start, 500) as Date).getTime()).toBe(60 * DAY);
  });
});

describe('buildPaymentRequest', () => {
  it('starts awaiting, with no receipt and an audit line', () => {
    const now = new Date('2026-12-14T10:00:00.000Z');
    const p = buildPaymentRequest({ kind: 'advance', amount: 60.004, dueAt: null, instructions: [{ label: 'Bank', details: 'x' }], now, by: 'buyer1' });
    expect(p.kind).toBe('advance');
    expect(p.amount).toBe(60);
    expect(p.status).toBe('awaiting');
    expect(p.proof).toBe(null);
    expect(p.submissionCount).toBe(0);
    expect(p.audit).toEqual([{ at: now, action: 'created', by: 'buyer1', note: '' }]);
  });
});

describe('who can do what to a payment request', () => {
  it('a receipt can be sent while open and under 5 attempts', () => {
    expect(canSubmitProof({ status: 'awaiting', submissionCount: 0 }).ok).toBe(true);
    expect(canSubmitProof({ status: 'rejected', submissionCount: 4 }).ok).toBe(true);
    expect(canSubmitProof({ status: 'rejected', submissionCount: 5 }).ok).toBe(false);
    expect(canSubmitProof({ status: 'submitted' }).reason).toBe('Your receipt is already being reviewed.');
    expect(canSubmitProof({ status: 'paid' }).reason).toBe('This payment is closed.');
    expect(canSubmitProof({ status: 'void' }).ok).toBe(false);
  });
  it('the seller can approve any open request, and reject only a submitted one', () => {
    expect(canApprove({ status: 'awaiting' })).toBe(true);
    expect(canApprove({ status: 'submitted' })).toBe(true);
    expect(canApprove({ status: 'rejected' })).toBe(true);
    expect(canApprove({ status: 'paid' })).toBe(false);
    expect(canApprove({ status: 'void' })).toBe(false);
    expect(canReject({ status: 'submitted' })).toBe(true);
    expect(canReject({ status: 'awaiting' })).toBe(false);
    expect(canReject({ status: 'paid' })).toBe(false);
  });
});

describe('settleTotals', () => {
  it('balance is always price minus paid, never negative', () => {
    expect(settleTotals(200, 0, 60)).toEqual({ amountPaid: 60, balanceDue: 140 });
    expect(settleTotals(200, 60, 140)).toEqual({ amountPaid: 200, balanceDue: 0 });
    expect(settleTotals(200, 200, 50)).toEqual({ amountPaid: 250, balanceDue: 0 });
  });
  it('rounding drift does not build up', () => {
    let paid = 0;
    let t = { amountPaid: 0, balanceDue: 0 };
    for (let i = 0; i < 3; i++) { t = settleTotals(0.9, paid, 0.1); paid = t.amountPaid; }
    expect(t.amountPaid).toBe(0.3);
    expect(t.balanceDue).toBe(0.6);
  });
  it('ignores negative or junk amounts', () => {
    expect(settleTotals(100, 20, -50)).toEqual({ amountPaid: 20, balanceDue: 80 });
    expect(settleTotals(100, NaN, NaN)).toEqual({ amountPaid: 0, balanceDue: 100 });
  });
});

describe('balanceReminderDue', () => {
  const now = new Date('2026-12-14T10:00:00.000Z');
  const due = (ms: number) => new Date(now.getTime() + ms);
  it('nothing more than 3 days before the due time', () => {
    expect(balanceReminderDue({ status: 'awaiting', dueAt: due(4 * DAY) }, now)).toBe(null);
  });
  it('the first reminder inside 3 days, once', () => {
    expect(balanceReminderDue({ status: 'awaiting', dueAt: due(2 * DAY) }, now)).toBe('first');
    expect(balanceReminderDue({ status: 'awaiting', dueAt: due(2 * DAY), remindedAt: now }, now)).toBe(null);
  });
  it('the final reminder on the due day, once, also when it is already late', () => {
    expect(balanceReminderDue({ status: 'awaiting', dueAt: due(5 * HOUR), remindedAt: now }, now)).toBe('final');
    expect(balanceReminderDue({ status: 'awaiting', dueAt: due(-2 * HOUR) }, now)).toBe('final');
    expect(balanceReminderDue({ status: 'awaiting', dueAt: due(5 * HOUR), finalRemindedAt: now }, now)).toBe(null);
  });
  it('no reminder for a paid or waiting-for-review request, or one with no due date', () => {
    expect(balanceReminderDue({ status: 'paid', dueAt: due(HOUR) }, now)).toBe(null);
    expect(balanceReminderDue({ status: 'submitted', dueAt: due(HOUR) }, now)).toBe(null);
    expect(balanceReminderDue({ status: 'awaiting', dueAt: null }, now)).toBe(null);
  });
});

describe('isOverdue', () => {
  const now = new Date('2026-12-14T10:00:00.000Z');
  it('open and past due', () => {
    expect(isOverdue({ status: 'awaiting', dueAt: new Date(now.getTime() - 1) }, now)).toBe(true);
    expect(isOverdue({ status: 'submitted', dueAt: new Date(now.getTime() - 1) }, now)).toBe(true);
    expect(isOverdue({ status: 'paid', dueAt: new Date(now.getTime() - 1) }, now)).toBe(false);
    expect(isOverdue({ status: 'awaiting', dueAt: new Date(now.getTime() + 1) }, now)).toBe(false);
    expect(isOverdue({ status: 'awaiting', dueAt: null }, now)).toBe(false);
  });
});
