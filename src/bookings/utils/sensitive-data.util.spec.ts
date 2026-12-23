/* eslint-disable prettier/prettier */
import { canSeeSensitive, clampRetentionDays, eraseSensitive, hasSensitiveAnswers, HIDDEN_TEXT, maskSensitive, sensitiveDue } from './sensitive-data.util';
import { answersFor, sanitizeQuestions } from './service-extras.util';

const people = [{ answers: [{ questionId: 'a', label: 'Name', answer: 'Ali' }, { questionId: 'b', label: 'CNIC', answer: '35202-1234567-1', sensitive: true }] }];

describe('private answers', () => {
  it('questions keep the flag only for plain types, answers carry it', () => {
    const qs = sanitizeQuestions([{ label: 'CNIC', type: 'text', sensitive: true }, { label: 'Agree', type: 'consent', sensitive: true }, { label: 'Age', type: 'text' }]);
    expect(qs[0]!.sensitive).toBe(true);
    expect(qs[1]!.sensitive).toBe(undefined);
    expect(qs[2]!.sensitive).toBe(undefined);
    const ans = answersFor(qs, { [qs[0]!.id]: '12345', [qs[2]!.id]: '30', [qs[1]!.id]: 'Ali Khan' });
    expect(ans.find((a) => a.label === 'CNIC')?.sensitive).toBe(true);
    expect(ans.find((a) => a.label === 'Age')?.sensitive).toBe(undefined);
  });
  it('detects them', () => {
    expect(hasSensitiveAnswers([], people)).toBe(true);
    expect(hasSensitiveAnswers([{ questionId: 'x', label: 'Age', answer: '3' }], [])).toBe(false);
  });
  it('masks only the private answers and keeps the original untouched', () => {
    const m: any = maskSensitive({ people, answers: [] });
    expect(m.people[0].answers[0].answer).toBe('Ali');
    expect(m.people[0].answers[1].answer).toBe(HIDDEN_TEXT);
    expect(people[0].answers[1].answer).toBe('35202-1234567-1');
  });
  it('erases them and marks the answer as deleted', () => {
    const e = eraseSensitive({ people, answers: [] });
    expect(e.people[0]!.answers![1]!.answer).toBe(''); expect(e.people[0]!.answers![1]!.erased).toBe(true);
    expect(e.people[0]!.answers![0]!.answer).toBe('Ali');
    expect((maskSensitive(e as any) as any).people[0].answers[1].answer).toBe('(deleted)');
  });
  it('is due only after the retention days', () => {
    const end = new Date('2026-01-10T00:00:00Z');
    expect(sensitiveDue(end, 30, new Date('2026-02-08T00:00:00Z'))).toBe(false);
    expect(sensitiveDue(end, 30, new Date('2026-02-09T00:00:00Z'))).toBe(true);
    expect(clampRetentionDays(0)).toBe(1);
    expect(clampRetentionDays(9999)).toBe(365);
    expect(clampRetentionDays('x')).toBe(30);
  });
  it('who may see them', () => {
    expect(canSeeSensitive({ role: 'seller' })).toBe(true);
    expect(canSeeSensitive({ role: 'staff', permissions: ['bookings.manage'] })).toBe(true);
    expect(canSeeSensitive({ role: 'staff', permissions: ['bookings.view'] })).toBe(false);
    expect(canSeeSensitive(null)).toBe(false);
  });
});
