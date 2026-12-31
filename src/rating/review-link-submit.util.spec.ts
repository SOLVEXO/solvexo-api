/* eslint-disable prettier/prettier */
import { cleanSubmission, isOwnReviewMedia, normalizeContact, reviewUploadFolder } from './review-link-submit.util';
import { DEFAULT_REVIEW_FORM, ReviewFormSettings, validateReviewFormPatch, resolveReviewForm } from './store-review-settings.util';
import { signReviewOrderToken, verifyReviewOrderToken } from './review-link-token.util';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-review-links';

const S = 'a'.repeat(24);
const form = (over: Partial<ReviewFormSettings> = {}): ReviewFormSettings => ({ ...DEFAULT_REVIEW_FORM, ...over });
const msg = (fn: () => unknown): string => { try { fn(); return ''; } catch (e: any) { return String(e?.message ?? e); } };

describe('normalizeContact', () => {
  it('lower-cases an email and keys it', () => {
    const c = normalizeContact('  Ayesha@Example.COM ');
    expect(c?.kind).toBe('email');
    expect(c?.value).toBe('ayesha@example.com');
    expect(c?.key).toBe('e:ayesha@example.com');
  });
  it('gives the same key for the same phone typed two ways', () => {
    expect(normalizeContact('+92 300-1234567')?.key).toBe(normalizeContact('923001234567')?.key);
    expect(normalizeContact('+92 300-1234567')?.value).toBe('+923001234567');
  });
  it('refuses nonsense', () => {
    expect(normalizeContact('')).toBe(null);
    expect(normalizeContact('not an email')).toBe(null);
    expect(normalizeContact('a@b')).toBe(null);
    expect(normalizeContact('123')).toBe(null);
    expect(normalizeContact({} as any)).toBe(null);
  });
});

describe('isOwnReviewMedia', () => {
  it('accepts only this store\'s own upload folder on our image host', () => {
    expect(isOwnReviewMedia(`https://res.cloudinary.com/x/image/upload/${reviewUploadFolder(S)}/a.jpg`, S)).toBe(true);
    expect(isOwnReviewMedia(`https://res.cloudinary.com/x/image/upload/${reviewUploadFolder('b'.repeat(24))}/a.jpg`, S)).toBe(false);
    expect(isOwnReviewMedia(`https://evil.example.com/${reviewUploadFolder(S)}/a.jpg`, S)).toBe(false);
    expect(isOwnReviewMedia(`http://res.cloudinary.com/${reviewUploadFolder(S)}/a.jpg`, S)).toBe(false);
    expect(isOwnReviewMedia('not a url', S)).toBe(false);
  });
});

describe('cleanSubmission', () => {
  const good = { name: 'Ayesha', contact: 'a@x.com', rating: 5, comment: 'Lovely' };

  it('cleans a normal submission', () => {
    const c = cleanSubmission(good, form(), S, null);
    expect(c.name).toBe('Ayesha');
    expect(c.rating).toBe(5);
    expect(c.comment).toBe('Lovely');
    expect(c.contact?.key).toBe('e:a@x.com');
    expect(c.productId).toBe(null);
  });
  it('needs 1 to 5 stars, a name and a contact', () => {
    expect(msg(() => cleanSubmission({ ...good, rating: 0 }, form(), S, null))).toContain('stars');
    expect(msg(() => cleanSubmission({ ...good, rating: 2.5 }, form(), S, null))).toContain('stars');
    expect(msg(() => cleanSubmission({ ...good, name: '  ' }, form(), S, null))).toContain('name');
    expect(msg(() => cleanSubmission({ ...good, contact: '' }, form(), S, null))).toContain('valid');
  });
  it('follows the seller\'s contact mode', () => {
    expect(msg(() => cleanSubmission({ ...good, contact: '03001234567' }, form({ contactMode: 'email' }), S, null))).toContain('email');
    expect(msg(() => cleanSubmission({ ...good, contact: 'a@x.com' }, form({ contactMode: 'phone' }), S, null))).toContain('phone');
    expect(cleanSubmission({ ...good, contact: '03001234567' }, form({ contactMode: 'phone' }), S, null).contact?.kind).toBe('phone');
  });
  it('an order link needs no contact and falls back to the buyer\'s name', () => {
    const c = cleanSubmission({ rating: 4 }, form(), S, { buyerName: 'Bilal' });
    expect(c.name).toBe('Bilal');
    expect(c.contact).toBe(null);
  });
  it('enforces a required comment and drops it when comments are off', () => {
    expect(msg(() => cleanSubmission({ ...good, comment: '' }, form({ commentRequired: true }), S, null))).toContain('few words');
    expect(cleanSubmission(good, form({ askComment: false }), S, null).comment).toBe('');
  });
  it('refuses photos that were not uploaded through this store\'s form', () => {
    expect(msg(() => cleanSubmission({ ...good, media: ['https://evil.example.com/a.jpg'] }, form(), S, null))).toContain('upload');
    const ok = `https://res.cloudinary.com/x/image/upload/${reviewUploadFolder(S)}/a.jpg`;
    expect(cleanSubmission({ ...good, media: [ok] }, form(), S, null).media).toEqual([ok]);
    expect(msg(() => cleanSubmission({ ...good, media: [ok] }, form({ askPhotos: false }), S, null))).toContain('Photos');
  });
  it('checks the seller\'s extra questions and drops unknown answers', () => {
    const f = form({ extraQuestions: [{ id: 'q1', label: 'How did you find us?', required: true }, { id: 'q2', label: 'Anything else?', required: false }] });
    expect(msg(() => cleanSubmission(good, f, S, null))).toContain('How did you find us?');
    const c = cleanSubmission({ ...good, answers: [{ questionId: 'q1', value: 'Instagram' }, { questionId: 'zzz', value: 'x' }] }, f, S, null);
    expect(c.extraAnswers).toEqual([{ question: 'How did you find us?', answer: 'Instagram' }]);
  });
  it('rejects a product id that is not an id', () => {
    expect(msg(() => cleanSubmission({ ...good, productId: 'abc' }, form(), S, null))).toContain('product');
  });
});

describe('review form settings', () => {
  it('uses the defaults when nothing was saved', () => {
    expect(resolveReviewForm(null)).toEqual(DEFAULT_REVIEW_FORM);
  });
  it('keeps only what was sent and cleans it', () => {
    const p = validateReviewFormPatch({ buttonText: '  Send  ', askPhotos: false, redirectUrl: 'https://shop.example.com/thanks' });
    expect(p.buttonText).toBe('Send');
    expect(p.askPhotos).toBe(false);
    expect(p.redirectUrl).toBe('https://shop.example.com/thanks');
    expect(Object.keys(p).length).toBe(3);
  });
  it('refuses unsafe or wrong values', () => {
    expect(msg(() => validateReviewFormPatch({ redirectUrl: 'javascript:alert(1)' }))).toContain('https');
    expect(msg(() => validateReviewFormPatch({ redirectUrl: 'http://x.com' }))).toContain('https');
    expect(msg(() => validateReviewFormPatch({ contactMode: 'none' }))).toContain('email');
    expect(msg(() => validateReviewFormPatch({ enabled: 'yes' }))).toContain('true or false');
    expect(msg(() => validateReviewFormPatch({ buttonText: '  ' }))).toContain('button');
    expect(msg(() => validateReviewFormPatch({ extraQuestions: [1, 2, 3, 4, 5, 6].map((n) => ({ label: `q${n}` })) }))).toContain('up to 5');
    expect(msg(() => validateReviewFormPatch({ extraQuestions: [{ label: '' }] }))).toContain('text');
    expect(msg(() => validateReviewFormPatch({ askComment: false, commentRequired: true }))).toContain('comment');
  });
  it('gives every extra question a unique id', () => {
    const p = validateReviewFormPatch({ extraQuestions: [{ id: 'a', label: 'One' }, { id: 'a', label: 'Two' }] });
    expect(p.extraQuestions!.length).toBe(2);
    expect(p.extraQuestions![0].id !== p.extraQuestions![1].id).toBe(true);
  });
});

describe('review order token', () => {
  it('round-trips the order and store', () => {
    const t = signReviewOrderToken('ord1', 'store1');
    expect(verifyReviewOrderToken(t)).toEqual({ orderId: 'ord1', storeId: 'store1', kind: 'order' });
  });
  it('rejects forged, expired and foreign tokens', () => {
    const t = signReviewOrderToken('ord1', 'store1');
    const [body, sig] = t.split('.');
    expect(verifyReviewOrderToken(`${body}.${sig}x`)).toBe(null);
    expect(verifyReviewOrderToken(`${Buffer.from('{"o":"ord2","s":"store1","e":9999999999999,"p":"review_order"}').toString('base64url')}.${sig}`)).toBe(null);
    expect(verifyReviewOrderToken(signReviewOrderToken('ord1', 'store1', -1))).toBe(null);
    expect(verifyReviewOrderToken('garbage')).toBe(null);
    expect(verifyReviewOrderToken(undefined)).toBe(null);
  });
});
