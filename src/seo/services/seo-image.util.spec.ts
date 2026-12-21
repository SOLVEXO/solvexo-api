import { firstPublicImage, publicImageUrl } from './seo-image.util';

describe('seo-image.util', () => {
  it('keeps real http(s) addresses', () => {
    expect(publicImageUrl('https://res.cloudinary.com/x/logo.png')).toBe('https://res.cloudinary.com/x/logo.png');
    expect(publicImageUrl('  http://a.com/i.jpg ')).toBe('http://a.com/i.jpg');
  });

  it('drops embedded data, other schemes, blanks, long and non-string values', () => {
    expect(publicImageUrl('data:image/png;base64,AAAA')).toBeNull();
    expect(publicImageUrl('javascript:alert(1)')).toBeNull();
    expect(publicImageUrl('//cdn.x.com/a.png')).toBeNull();
    expect(publicImageUrl('')).toBeNull();
    expect(publicImageUrl(null)).toBeNull();
    expect(publicImageUrl(42)).toBeNull();
    expect(publicImageUrl('https://a.com/' + 'x'.repeat(2100))).toBeNull();
  });

  it('firstPublicImage skips a data URI and uses the next usable image', () => {
    expect(firstPublicImage(['data:image/png;base64,AAAA', undefined, 'https://a.com/p.jpg'])).toBe('https://a.com/p.jpg');
    expect(firstPublicImage(['data:image/png;base64,AAAA'])).toBeNull();
  });
});
