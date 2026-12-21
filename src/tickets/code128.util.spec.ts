import { CODE128_PATTERNS, canEncodeCode128B, code128Bars, code128TotalModules, code128Widths } from './code128.util';

/** Dark/light module string of one pattern, e.g. '212222' -> 11011001100. */
const modules = (widths: string): string => widths.split('').map((w, i) => (i % 2 === 0 ? '1' : '0').repeat(Number(w))).join('');

describe('Code 128 table', () => {
  it('has 107 patterns: 106 symbols of 11 modules and the 13-module stop', () => {
    expect(CODE128_PATTERNS).toHaveLength(107);
    CODE128_PATTERNS.slice(0, 106).forEach((p) => {
      expect(p).toHaveLength(6);
      expect(p.split('').reduce((a, c) => a + Number(c), 0)).toBe(11);
    });
    expect(CODE128_PATTERNS[106].split('').reduce((a, c) => a + Number(c), 0)).toBe(13);
  });

  it('keeps the dark bars of every symbol at an even total width', () => {
    CODE128_PATTERNS.slice(0, 106).forEach((p) => {
      expect((Number(p[0]) + Number(p[2]) + Number(p[4])) % 2).toBe(0);
    });
  });

  it('has no two identical patterns', () => {
    expect(new Set(CODE128_PATTERNS).size).toBe(107);
  });

  it('matches the published module strings of value 0, 1, 2, Start A/B and Stop', () => {
    expect(modules(CODE128_PATTERNS[0])).toBe('11011001100');
    expect(modules(CODE128_PATTERNS[1])).toBe('11001101100');
    expect(modules(CODE128_PATTERNS[2])).toBe('11001100110');
    expect(modules(CODE128_PATTERNS[103])).toBe('11010000100');
    expect(modules(CODE128_PATTERNS[104])).toBe('11010010000');
    expect(modules(CODE128_PATTERNS[106])).toBe('1100011101011');
  });
});

describe('code128Widths', () => {
  it('encodes start B, the characters, a checksum and the stop', () => {
    // "A" = value 33; checksum = (104 + 33*1) % 103 = 34
    const widths = code128Widths('A');
    const expected = [104, 33, 34, 106].flatMap((v) => CODE128_PATTERNS[v].split('').map(Number));
    expect(widths).toEqual(expected);
  });

  it('gives a ticket code a bar count that matches its symbol count', () => {
    const code = 'TK-AB23-CD45-EF67';
    expect(code128Bars(code)).toHaveLength((code.length + 2) * 3 + 4); // (start + chars + check) x 3 bars + stop's 4 bars
    expect(code128TotalModules(code)).toBe((code.length + 2) * 11 + 13);
  });

  it('refuses text subset B cannot hold', () => {
    expect(canEncodeCode128B('TK-AB23')).toBe(true);
    expect(canEncodeCode128B('')).toBe(false);
    expect(canEncodeCode128B('ال')).toBe(false);
    expect(() => code128Widths('ا')).toThrow();
  });
});
