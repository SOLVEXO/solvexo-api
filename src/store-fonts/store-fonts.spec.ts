import { BadRequestException, ConflictException } from '@nestjs/common';
import { detectFontFormat, normaliseFamily, normaliseStyle, normaliseWeight } from './font-file.util';
import { StoreFontsService } from './store-fonts.service';

const bytes = (head: number[] | string, len = 64) => {
  const b = Buffer.alloc(len);
  if (typeof head === 'string') b.write(head, 0, 'latin1'); else head.forEach((v, i) => { b[i] = v; });
  return b;
};

describe('font file rules', () => {
  it('recognises real fonts by their first bytes', () => {
    expect(detectFontFormat(bytes('wOF2'))).toBe('woff2');
    expect(detectFontFormat(bytes('wOFF'))).toBe('woff');
    expect(detectFontFormat(bytes('OTTO'))).toBe('otf');
    expect(detectFontFormat(bytes([0, 1, 0, 0]))).toBe('ttf');
    expect(detectFontFormat(bytes('true'))).toBe('ttf');
  });

  it('refuses anything else, however it is named', () => {
    expect(detectFontFormat(bytes('<svg xmlns'))).toBe(null);
    expect(detectFontFormat(bytes('%PDF-1.7'))).toBe(null);
    expect(detectFontFormat(bytes('PK\u0003\u0004'))).toBe(null);
    expect(detectFontFormat(Buffer.alloc(4))).toBe(null);
    expect(detectFontFormat(null)).toBe(null);
  });

  it('keeps family names plain, so they are safe in CSS', () => {
    expect(normaliseFamily('  Brand   Sans ')).toBe('Brand Sans');
    expect(normaliseFamily('Brand-Serif 2')).toBe('Brand-Serif 2');
    expect(normaliseFamily('a')).toBe(null);
    expect(normaliseFamily('x'.repeat(61))).toBe(null);
    expect(normaliseFamily('Bad"; } body { x: y')).toBe(null);
    expect(normaliseFamily("Bad'Name")).toBe(null);
    expect(normaliseFamily('url(evil)')).toBe(null);
    expect(normaliseFamily(42)).toBe(null);
  });

  it('only accepts real weights and styles', () => {
    expect(normaliseWeight('700')).toBe(700);
    expect(normaliseWeight(450)).toBe(null);
    expect(normaliseStyle('italic')).toBe('italic');
    expect(normaliseStyle('oblique')).toBe(null);
  });
});

function makeService(opts: { count?: number; existing?: any } = {}) {
  const calls: { upload: any[]; deleted: string[]; saved: any[] } = { upload: [], deleted: [], saved: [] };
  const lean = (v: any) => ({ lean: () => Promise.resolve(v) });
  const model: any = {
    findOne: () => lean(opts.existing ?? null),
    countDocuments: () => Promise.resolve(opts.count ?? 0),
    findOneAndUpdate: (_f: any, u: any) => { calls.saved.push(u); return lean({ _id: '64b000000000000000000009', family: 'Brand Sans', weight: 400, style: 'normal', format: 'woff2', url: 'https://x/f', bytes: 64 }); },
  };
  const storeDoc = { _id: '64b000000000000000000001', sellerId: 'seller', isDelete: false };
  const storeQuery = () => { const q: any = Promise.resolve(storeDoc); q.lean = () => Promise.resolve(storeDoc); q.select = () => q; return q; };
  const databaseService: any = { repositories: { storeModel: { findById: storeQuery, findOne: storeQuery } } };
  const uploadService: any = {
    uploadFile: (file: any, o: any) => { calls.upload.push({ file, o }); return Promise.resolve({ url: 'https://res.cloudinary.com/x/raw/new.woff2', publicId: 'store-fonts/s/new' }); },
    deleteFile: (id: string) => { calls.deleted.push(id); return Promise.resolve(); },
  };
  const service = new StoreFontsService(model, databaseService, uploadService);
  return { service, calls };
}
const STORE = '64b000000000000000000001';

describe('StoreFontsService.upload', () => {
  it('stores a real font as a plain raw file in the store folder', async () => {
    const { service, calls } = makeService();
    const res: any = await service.upload(STORE, 'seller', { buffer: bytes('wOF2') }, { family: 'Brand Sans', weight: '400' });
    expect(res.data.family).toBe('Brand Sans');
    expect(calls.upload[0].file.mimetype).toBe('application/octet-stream');
    expect(calls.upload[0].o.folder).toBe(`store-fonts/${STORE}`);
    expect(calls.saved[0].$set.format).toBe('woff2');
  });

  it('refuses a file that is not a font, a bad name and a too-big file', async () => {
    const { service } = makeService();
    await expect(service.upload(STORE, 'seller', { buffer: bytes('<svg') }, { family: 'Brand Sans' })).rejects.toThrow(BadRequestException);
    await expect(service.upload(STORE, 'seller', { buffer: bytes('wOF2') }, { family: 'Bad"; x' })).rejects.toThrow(BadRequestException);
    await expect(service.upload(STORE, 'seller', { buffer: Buffer.concat([bytes('wOF2'), Buffer.alloc(2 * 1024 * 1024)]) }, { family: 'Brand Sans' })).rejects.toThrow(BadRequestException);
    await expect(service.upload(STORE, 'seller', undefined, { family: 'Brand Sans' })).rejects.toThrow(BadRequestException);
  });

  it('caps the number of font files, but lets an existing one be replaced (the old file is deleted)', async () => {
    const full = makeService({ count: 24 });
    await expect(full.service.upload(STORE, 'seller', { buffer: bytes('wOF2') }, { family: 'Brand Sans' })).rejects.toThrow(ConflictException);

    const replace = makeService({ count: 24, existing: { publicId: 'store-fonts/s/old' } });
    await replace.service.upload(STORE, 'seller', { buffer: bytes('wOF2') }, { family: 'Brand Sans' });
    expect(replace.calls.deleted).toEqual(['store-fonts/s/old']);
  });
});
