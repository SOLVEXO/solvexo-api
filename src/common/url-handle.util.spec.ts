import { normalizeUrlHandle } from './url-handle.util';

describe('normalizeUrlHandle', () => {
  it('lowercases, joins words with hyphens and strips symbols', () => {
    expect(normalizeUrlHandle('Blue Running_Shoes!')).toBe('blue-running-shoes');
  });
  it('collapses repeated hyphens and trims them', () => {
    expect(normalizeUrlHandle('--a---b--')).toBe('a-b');
  });
  it('refuses a handle longer than 80 characters', () => {
    expect(() => normalizeUrlHandle('a'.repeat(200))).toThrow();
  });
  it('refuses a handle with nothing usable in it', () => {
    expect(() => normalizeUrlHandle('!!!')).toThrow();
  });
});
