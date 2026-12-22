import { textDirection } from './text-direction.util';

describe('textDirection', () => {
  it('right to left for Urdu, Arabic, Persian, Hebrew and the other RTL languages', () => {
    for (const code of ['ur', 'ar', 'fa', 'he', 'ps', 'sd', 'yi', 'dv', 'ug', 'AR']) expect(textDirection(code)).toBe('rtl');
  });
  it('left to right for everything else and for missing values', () => {
    for (const code of ['en', 'hi', 'fr', 'zh', '', null, undefined]) expect(textDirection(code as any)).toBe('ltr');
  });
});
