import { hasAtMost3Decimals, incField, isValidQty, pipeOpts, q3 } from './qty.util';

describe('qty.util (kg quantities)', () => {
  it('q3 removes float drift', () => {
    expect(q3(10 - 0.3 - 0.4)).toBe(9.3);
    expect(q3(0.1 + 0.2)).toBe(0.3);
  });
  it('a kg item takes up to 3 decimals; a unit item stays whole', () => {
    expect(isValidQty(0.75, true)).toBe(true);
    expect(isValidQty(0.0005, true)).toBe(false);
    expect(isValidQty(0, true)).toBe(false);
    expect(isValidQty(-1, true)).toBe(false);
    expect(isValidQty(2, false)).toBe(true);
    expect(isValidQty(0.5, false)).toBe(false);
    expect(isValidQty(NaN, true)).toBe(false);
    expect(hasAtMost3Decimals(1.234)).toBe(true);
    expect(hasAtMost3Decimals(1.2345)).toBe(false);
  });
  it('whole changes stay a plain $inc; a fraction becomes an exact rounded pipeline', () => {
    expect(incField('stock', -3)).toEqual({ $inc: { stock: -3 } });
    expect(pipeOpts(-3)).toEqual({});
    const f = incField('stock', -0.3);
    expect(Array.isArray(f)).toBe(true);
    expect(f[0].$set.stock.$round[1]).toBe(3);
    expect(pipeOpts(-0.3)).toEqual({ updatePipeline: true });
  });
});
