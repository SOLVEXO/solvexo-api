import { checkRobotsTxt } from './robots-txt.util';

const ok = (t: string) => checkRobotsTxt(t);

describe('checkRobotsTxt', () => {
  it('accepts a normal file and keeps it as written', () => {
    const r = ok('User-agent: *\nDisallow: /cart\nAllow: /\n# note\nSitemap: https://x.com/sitemap.xml\n');
    expect(r.warnings).toEqual([]);
    expect(r.text.startsWith('User-agent: *')).toBe(true);
  });
  it('accepts CRLF text and several agents sharing one group', () => {
    expect(() => ok('User-agent: Googlebot\r\nUser-agent: Bingbot\r\nDisallow: /private\r\n')).not.toThrow();
  });
  it('refuses a line that is not "Directive: value"', () => {
    expect(() => ok('User-agent: *\nDisallow /cart')).toThrow(/Line 2/);
  });
  it('refuses an unknown directive', () => {
    expect(() => ok('User-agent: *\nNoindex: /x')).toThrow(/not a known directive/);
  });
  it('refuses a rule before any User-agent', () => {
    expect(() => ok('Disallow: /cart')).toThrow(/User-agent/);
  });
  it('refuses HTML and non-text', () => {
    expect(() => ok('<html>User-agent: *</html>')).toThrow(/plain text/);
    expect(() => checkRobotsTxt(5)).toThrow();
    expect(() => ok('User-agent: *\u0000')).toThrow();
  });
  it('a path must start with /, a sitemap must be a full address, a delay a number', () => {
    expect(() => ok('User-agent: *\nDisallow: cart')).toThrow(/start with \//);
    expect(() => ok('Sitemap: /sitemap.xml')).toThrow(/full web address/);
    expect(() => ok('User-agent: *\nCrawl-delay: soon')).toThrow(/number/);
  });
  it('an empty Disallow is allowed (it means allow everything)', () => {
    expect(() => ok('User-agent: *\nDisallow:')).not.toThrow();
  });
  it('warns, but still saves, when the whole store is blocked for everyone', () => {
    expect(ok('User-agent: *\nDisallow: /').warnings.length).toBe(1);
    expect(ok('User-agent: BadBot\nDisallow: /').warnings).toEqual([]);
  });
  it('refuses a file over 5000 characters', () => {
    expect(() => ok('User-agent: *\n' + 'Disallow: /a\n'.repeat(500))).toThrow(/5000/);
  });
});
