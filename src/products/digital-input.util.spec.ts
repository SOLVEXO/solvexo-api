import { normalizeDigital } from './digital-input.util';

const f = (n: string, u: string, size = 10) => ({ url: 'private/digital-products/' + u, name: n, size });

describe('normalizeDigital', () => {
  it('keeps indexes stable, archives removed files, appends new', () => {
    const a = normalizeDigital({ files: [f('a.pdf', 'a'), f('b.zip', 'b')], downloadLimit: '3', linkExpiryDays: 7 });
    const b = normalizeDigital({ files: [f('b.zip', 'b'), f('c.mp3', 'c')] }, a);
    expect(b.files.map((x: any) => `${x.url.slice(-1)}:${x.archived}:${x.position}`)).toEqual(['a:true:0', 'b:false:0', 'c:false:1']);
    expect(b.downloadLimit).toBe('3');
  });

  it('accepts every allowed type', () => {
    for (const ext of ['pdf', 'zip', 'epub', 'mp3', 'wav', 'mp4', 'mov', 'ttf', 'otf', 'woff2', 'png', 'jpg', 'svg', 'psd', 'ai', 'fig', 'docx', 'xlsx', 'pptx', 'txt', 'csv']) {
      expect(normalizeDigital({ files: [f(`x.${ext}`, 'x')] }).files.length).toBe(1);
    }
  });

  it('blocks executables and unlisted types, whatever the case', () => {
    for (const name of ['x.exe', 'x.EXE', 'x.bat', 'x.sh', 'x.msi', 'x.apk', 'x.ps1', 'x.jar', 'x.dmg', 'x.unknown', 'noext', 'x.pdf.exe']) {
      expect(() => normalizeDigital({ files: [f(name, 'x')] })).toThrow();
    }
  });

  it('rejects oversize files, external links, other folders and path tricks', () => {
    expect(() => normalizeDigital({ files: [f('a.pdf', 'a', 3 * 1024 * 1024 * 1024)] })).toThrow('2 GB');
    for (const url of ['https://evil.example/x.pdf', 'private/kyc-documents/x', 'private/digital-products/../kyc/x', '/etc/passwd']) {
      expect(() => normalizeDigital({ files: [{ url, name: 'a.pdf', size: 1 }] })).toThrow('uploaded through');
    }
  });

  it('validates the delivery settings', () => {
    expect(() => normalizeDigital({ files: [f('a.pdf', 'a')], downloadLimit: '9' })).toThrow('downloadLimit');
    expect(() => normalizeDigital({ files: [f('a.pdf', 'a')], linkExpiryDays: 0 })).toThrow('linkExpiryDays');
    expect(() => normalizeDigital({ files: [f('a.pdf', 'a')], linkExpiryDays: 4000 })).toThrow('linkExpiryDays');
    expect(() => normalizeDigital({ files: [] })).toThrow('At least one file');
    expect(() => normalizeDigital({ files: [f('a.pdf', 'a')], licenseKeys: { enabled: true, activationLimit: 0 } })).toThrow('activationLimit');
    expect(() => normalizeDigital('nope')).toThrow('digital must be an object');
  });

  it('a legacy file url already on the product stays valid on edit', () => {
    const legacy = { files: [{ url: 'https://old.example/x.pdf', name: 'x.pdf', size: 1 }] };
    expect(normalizeDigital({ files: [{ url: 'https://old.example/x.pdf', name: 'x.pdf', size: 1 }] }, legacy).files.length).toBe(1);
  });

  it('only descriptive fields are taken from the client for server-managed parts', () => {
    const r = normalizeDigital({ files: [f('a.pdf', 'a')], preview: { enabled: true, sourceFileIndex: 0, previewSourcePublicId: 'attacker' } });
    expect(JSON.stringify(r.preview)).toBe(JSON.stringify({ enabled: true, sourceFileIndex: 0 }));
  });
});

describe('access links', () => {
  const { publicDigitalView } = require('./digital-input.util');

  it('accepts a link-only product (no files)', () => {
    const r = normalizeDigital({ files: [], accessLinks: [{ label: 'Private community', url: 'https://discord.gg/abc' }] });
    expect(r.accessLinks).toEqual([{ label: 'Private community', url: 'https://discord.gg/abc', position: 0 }]);
    expect(r.files).toEqual([]);
  });

  it('still needs a file or a link', () => {
    expect(() => normalizeDigital({ files: [], accessLinks: [] })).toThrow('At least one file or access link');
  });

  it('refuses unsafe links', () => {
    for (const url of ['http://example.com', 'javascript:alert(1)', 'https://user:pw@example.com', 'https://localhost/x', 'https://127.0.0.1/x', 'https://10.0.0.1/x', 'not a url', 'ftp://x.com']) {
      expect(() => normalizeDigital({ files: [f('a.pdf', 'a')], accessLinks: [{ label: 'x', url }] })).toThrow();
    }
    expect(() => normalizeDigital({ files: [f('a.pdf', 'a')], accessLinks: Array.from({ length: 11 }, () => ({ label: 'x', url: 'https://a.com' })) })).toThrow('At most 10');
  });

  it('keeps existing links when the update does not mention them', () => {
    const a = normalizeDigital({ files: [f('a.pdf', 'a')], accessLinks: [{ label: 'Chat', url: 'https://t.me/x' }] });
    const b = normalizeDigital({ downloadLimit: '3' }, a);
    expect(b.accessLinks.length).toBe(1);
  });

  it('never shows files, links or license settings to a shopper', () => {
    const v = publicDigitalView({ files: [{ url: 'private/digital-products/a', archived: false }, { url: 'x', archived: true }], accessLinks: [{ label: 'a', url: 'https://a.com' }], licenseKeys: { enabled: true }, preview: { enabled: true }, downloadLimit: '3' });
    expect(JSON.stringify(v)).not.toContain('private/digital-products');
    expect(JSON.stringify(v)).not.toContain('https://a.com');
    expect(v.fileCount).toBe(1);
    expect(v.linkCount).toBe(1);
    expect(v.previewAvailable).toBe(true);
  });
});

describe('digital preview choices', () => {
  const f = (name: string, id: string) => ({ name, url: `private/digital-products/${id}`, mimeType: 'application/pdf' });
  const files = [f('a.pdf', 'a'), f('b.pdf', 'b')];

  it('picks the source by storage id and keeps pages and watermark', () => {
    const r = normalizeDigital({ files, preview: { enabled: true, sourceFileUrl: 'private/digital-products/b', pageCount: 5, watermarkText: '  My Shop ' } });
    expect(r.preview.sourceFileIndex).toBe(1);
    expect(r.preview.pageCount).toBe(5);
    expect(r.preview.watermarkText).toBe('My Shop');
  });

  it('refuses a page count outside 1-10', () => {
    expect(() => normalizeDigital({ files, preview: { enabled: true, pageCount: 11 } })).toThrow('from 1 to 10');
    expect(() => normalizeDigital({ files, preview: { enabled: true, pageCount: 0 } })).toThrow('from 1 to 10');
  });
});
