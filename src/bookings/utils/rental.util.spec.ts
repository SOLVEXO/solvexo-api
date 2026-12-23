import { dayOf, freeForPeriod, freePerDay, normalizeRentalInput, rentalDays, rentalPrice, rentalSettingsOf } from './rental.util';

describe('rentals', () => {
  it('parses plain days only', () => {
    expect(dayOf('2026-03-05')?.toISOString().slice(0, 10)).toBe('2026-03-05');
    expect(dayOf('2026-02-30')).toBe(null);
    expect(dayOf('soon')).toBe(null);
    expect(dayOf(undefined)).toBe(null);
  });
  it('counts days like nights', () => {
    expect(rentalDays(dayOf('2026-03-01')!, dayOf('2026-03-04')!)).toBe(3);
  });
  it('free items per day: the return day is free again', () => {
    const b = [{ date: '2026-03-01', rentalEnd: '2026-03-03', rentalUnits: 2 }];
    const d = freePerDay(b, dayOf('2026-03-01')!, dayOf('2026-03-05')!, 3);
    expect(d.map((x) => x.free)).toEqual([1, 1, 3, 3]);
    expect(freeForPeriod(d)).toBe(1);
    expect(freeForPeriod([])).toBe(0);
  });
  it('never goes below zero', () => {
    const b = [{ date: '2026-03-01', rentalEnd: '2026-03-02', rentalUnits: 5 }];
    expect(freePerDay(b, dayOf('2026-03-01')!, dayOf('2026-03-02')!, 2)[0].free).toBe(0);
  });
  it('validates seller input', () => {
    expect(normalizeRentalInput({ rentalUnits: 3, rentalMinDays: 2, rentalMaxDays: 10, rentalDeposit: 50.555 })).toEqual({ rentalUnits: 3, rentalMinDays: 2, rentalMaxDays: 10, rentalDeposit: 50.56 });
    expect(() => normalizeRentalInput({ rentalUnits: 0 })).toThrow();
    expect(() => normalizeRentalInput({ rentalMinDays: 5, rentalMaxDays: 2 })).toThrow();
    expect(() => normalizeRentalInput({ rentalDeposit: -1 })).toThrow();
  });
  it('prices days x items, deposit apart', () => {
    const s = rentalSettingsOf({ price: 20, rentalUnits: 2, rentalDeposit: 100 });
    expect(rentalPrice(3, 2, s)).toEqual({ subtotal: 120, deposit: 200 });
  });
});
