import { validateCardLook } from './section-settings.validator';

describe('validateCardLook', () => {
  it('accepts a full valid look and nothing', () => {
    expect(() => validateCardLook(undefined, 'p')).not.toThrow();
    expect(() => validateCardLook({ bg: '#ffffff', borderWidth: 2, borderColor: '#000000', radius: 18, shadowX: 6, shadowY: 6, shadowBlur: 0, shadowColor: '#000000', rotate: -2, padding: 12, hover: 'lift' }, 'p')).not.toThrow();
  });
  it('rejects unknown keys, bad colours, ranges and hover values', () => {
    expect(() => validateCardLook({ nope: 1 }, 'p')).toThrow();
    expect(() => validateCardLook({ bg: 'red' }, 'p')).toThrow();
    expect(() => validateCardLook({ rotate: 90 }, 'p')).toThrow();
    expect(() => validateCardLook({ hover: 'explode' }, 'p')).toThrow();
    expect(() => validateCardLook([], 'p')).toThrow();
  });
});
