import { sellableStock } from './stock-availability.util';

describe('sellableStock (till-visible quantity)', () => {
  it('does not count damaged-on-arrival units as sellable', () => {
    // 18.4 kg sellable, then 0.6 good + 0.15 damaged received: on-hand 19.15, damaged bucket 0.15
    expect(sellableStock({ stock: 19.15, damagedStock: 0.15 })).toBe(19);
  });
  it('a damaged-only receipt leaves the sellable quantity unchanged', () => {
    expect(sellableStock({ stock: 10, damagedStock: 0 })).toBe(10);
    expect(sellableStock({ stock: 12, damagedStock: 2 })).toBe(10);
  });
  it('also excludes reserved and in-transit units and snaps float drift to 3 decimals', () => {
    expect(sellableStock({ stock: 10.7, committedStock: 0.3, damagedStock: 0.1, inTransitStock: 0.2 })).toBe(10.1);
  });
});
