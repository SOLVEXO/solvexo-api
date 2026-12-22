import { normalizeImageAlts } from './product-input.util';

const imgs = ['https://x.com/a.jpg', 'https://x.com/b.jpg'];

describe('normalizeImageAlts', () => {
  it('keeps a description only for photos the product has', () => {
    const out = normalizeImageAlts([{ url: imgs[0], alt: ' Red  shoe ' }, { url: 'https://x.com/gone.jpg', alt: 'x' }], imgs);
    expect(out).toEqual([{ url: imgs[0], alt: 'Red shoe' }]);
  });
  it('drops empty descriptions and duplicates', () => {
    const out = normalizeImageAlts([{ url: imgs[0], alt: '' }, { url: imgs[1], alt: 'One' }, { url: imgs[1], alt: 'Two' }], imgs);
    expect(out).toEqual([{ url: imgs[1], alt: 'One' }]);
  });
  it('refuses a description over 125 characters', () => {
    expect(() => normalizeImageAlts([{ url: imgs[0], alt: 'a'.repeat(126) }], imgs)).toThrow();
  });
  it('refuses a wrong shape', () => {
    expect(() => normalizeImageAlts('nope', imgs)).toThrow();
    expect(() => normalizeImageAlts([{ url: imgs[0], alt: 5 }], imgs)).toThrow();
  });
  it('treats missing input as no descriptions', () => {
    expect(normalizeImageAlts(undefined, imgs)).toEqual([]);
  });
});
