/* eslint-disable prettier/prettier */
import { assertIntakeFile, normalizeIntakeAnswer, INTAKE_MAX_BYTES } from './utils/intake-file.util';
import { answersFor, sanitizeQuestions } from './utils/service-extras.util';
import { BookingsService } from './bookings.service';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF');
const file = (name: string, mime: string, buf: Buffer = PDF, size = buf.length): any => ({ originalname: name, mimetype: mime, buffer: buf, size });
const own = (store: string, n = 'a') => `private/booking-intake/${store}/${n}`;

describe('intake file check', () => {
  it('accepts a real PDF and refuses wrong types, fake content and big files', () => {
    expect(() => assertIntakeFile(file('report.pdf', 'application/pdf'))).not.toThrow();
    expect(() => assertIntakeFile(file('tool.exe', 'application/octet-stream'))).toThrow();
    expect(() => assertIntakeFile(file('page.html', 'text/html'))).toThrow();
    expect(() => assertIntakeFile(file('photo.png', 'image/png', Buffer.from('<html><script>x</script>')))).toThrow();
    expect(() => assertIntakeFile(file('big.pdf', 'application/pdf', PDF, INTAKE_MAX_BYTES + 1))).toThrow();
    expect(() => assertIntakeFile(undefined)).toThrow();
  });
});

describe('the answer to a file question', () => {
  const q = sanitizeQuestions([{ label: 'Attach your report', type: 'file', required: true }]);
  it('keeps the file type and ignores a customer-made "required" bypass', () => {
    expect(q[0].type).toBe('file');
    expect(q[0].required).toBe(true);
  });
  it('is required when the seller said so', () => {
    expect(() => answersFor(q, {}, { storeId: 's1' })).toThrow();
  });
  it('accepts only files this store uploaded, at most 3', () => {
    const ok = JSON.stringify([{ id: own('s1', 'x'), name: 'report.pdf', t: 'raw' }]);
    const out = answersFor(q, { [q[0].id]: ok }, { storeId: 's1' });
    expect(out.length).toBe(1);
    expect(JSON.parse(out[0].answer)[0].id).toBe(own('s1', 'x'));
    // another store's file, a path trick, a made-up id, too many files
    expect(() => answersFor(q, { [q[0].id]: JSON.stringify([{ id: own('s2', 'x'), name: 'a', t: 'raw' }]) }, { storeId: 's1' })).toThrow();
    expect(() => answersFor(q, { [q[0].id]: JSON.stringify([{ id: own('s1', '../../secret'), name: 'a', t: 'raw' }]) }, { storeId: 's1' })).toThrow();
    expect(() => answersFor(q, { [q[0].id]: JSON.stringify([{ id: 'users/avatar.png', name: 'a', t: 'image' }]) }, { storeId: 's1' })).toThrow();
    expect(() => normalizeIntakeAnswer('s1', JSON.stringify([1, 2, 3, 4].map((n) => ({ id: own('s1', String(n)), name: 'f', t: 'raw' }))))).toThrow();
    expect(() => normalizeIntakeAnswer('s1', 'not json')).toThrow();
  });
  it('cannot be used where no store is known', () => {
    expect(() => answersFor(q, { [q[0].id]: JSON.stringify([{ id: own('s1'), name: 'a', t: 'raw' }]) })).toThrow();
  });
  it('a seller entering a booking may skip it', () => {
    expect(answersFor(q, {}, { skipRequired: true, storeId: 's1' })).toEqual([]);
  });
});

describe('uploading', () => {
  const make = (asks: boolean) => {
    const uploads: any[] = [];
    const svc: any = Object.create(BookingsService.prototype);
    Object.defineProperty(svc, 'serviceModel', { get: () => ({ exists: async (f: any) => (asks && f['questions.type'] === 'file' && f.storeId === 's1' ? { _id: 'x' } : null) }) });
    svc.upload = { uploadPrivateFile: async (f: any, folder: string) => { uploads.push(folder); return { publicId: `${folder}/abc`, mimeType: 'application/pdf', fileSize: 10 }; } };
    return { svc, uploads };
  };
  it('works only when the store asks for a file, and stores it privately in the store folder', async () => {
    const a = make(true);
    const r = await a.svc.uploadIntakeFile('s1', file('report.pdf', 'application/pdf'));
    expect(r.data.id).toBe('private/booking-intake/s1/abc');
    expect(a.uploads).toEqual(['private/booking-intake/s1']);
    await expect(make(false).svc.uploadIntakeFile('s1', file('report.pdf', 'application/pdf'))).rejects.toThrow();
  });
  it('refuses a bad file before anything is stored', async () => {
    const a = make(true);
    await expect(a.svc.uploadIntakeFile('s1', file('tool.exe', 'application/octet-stream'))).rejects.toThrow();
    expect(a.uploads.length).toBe(0);
  });
});

describe('the seller opens an attached file', () => {
  it('only a file that belongs to that booking', async () => {
    const svc: any = Object.create(BookingsService.prototype);
    svc.verifySellerBooking = async () => ({ answers: [{ questionId: 'q', label: 'Report', answer: JSON.stringify([{ id: own('s1', 'mine'), name: 'r.pdf', t: 'raw' }]) }] });
    svc.upload = { generateSignedUrl: (id: string) => `https://signed/${id}` };
    const ok = await svc.intakeFileUrl('sel', 's1', 'b1', own('s1', 'mine'));
    expect(ok.data.url).toBe(`https://signed/${own('s1', 'mine')}`);
    await expect(svc.intakeFileUrl('sel', 's1', 'b1', own('s1', 'someone-elses'))).rejects.toThrow();
  });
});
