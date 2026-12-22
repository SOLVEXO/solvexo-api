import { composeSeoTitle } from './seo-title.util';

describe('composeSeoTitle', () => {
  it('uses the seller written title exactly as written', () => {
    expect(composeSeoTitle('  Best Shoes Online ', 'Shoes', 'Acme')).toBe('Best Shoes Online');
  });
  it('puts the store name behind a generated page title', () => {
    expect(composeSeoTitle(null, 'Shoes', 'Acme')).toBe('Shoes – Acme');
    expect(composeSeoTitle('', 'Collections', 'Acme')).toBe('Collections – Acme');
  });
  it('falls back to the store name when the page has no name or is the store name', () => {
    expect(composeSeoTitle(undefined, '', 'Acme')).toBe('Acme');
    expect(composeSeoTitle(undefined, 'Acme', 'Acme')).toBe('Acme');
  });
  it('never adds a dangling separator when the store name is missing', () => {
    expect(composeSeoTitle(null, 'Shoes', '')).toBe('Shoes');
  });
});
