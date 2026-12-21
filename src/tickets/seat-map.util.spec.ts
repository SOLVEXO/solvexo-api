import { normalizeSeatSections, unitPriceForSeats } from './seat-map.util';

const secs = normalizeSeatSections([
  { id: 'A', name: 'Front', rows: 2, seatsPerRow: 3, price: 2500 },
  { id: 'B', name: 'Back', rows: 2, seatsPerRow: 3, price: '1500.456' },
  { id: 'C', name: 'Free', rows: 1, seatsPerRow: 2 },
]);

describe('seat block prices', () => {
  it('keeps a valid price, rounds to cents, leaves empty as null', () => {
    expect(secs[0].price).toBe(2500);
    expect(secs[1].price).toBe(1500.46);
    expect(secs[2].price).toBe(null);
  });
  it('refuses zero, negative and text prices', () => {
    for (const bad of [0, -5, 'abc']) {
      expect(() => normalizeSeatSections([{ id: 'A', name: 'X', rows: 1, seatsPerRow: 1, price: bad }])).toThrow();
    }
  });
  it('one block gives its price; no price block gives null', () => {
    expect(unitPriceForSeats(secs, ['A:1:1', 'A:2:3'])).toBe(2500);
    expect(unitPriceForSeats(secs, ['C:1:1'])).toBe(null);
    expect(unitPriceForSeats(secs, [])).toBe(null);
  });
  it('seats from blocks with different prices are refused', () => {
    expect(() => unitPriceForSeats(secs, ['A:1:1', 'B:1:1'])).toThrow();
    expect(() => unitPriceForSeats(secs, ['A:1:1', 'C:1:1'])).toThrow();
  });
});
