/* eslint-disable prettier/prettier */
import { sanitizePersonQuestions, personDetailsFor } from './utils/person-details.util';

describe('per-person details', () => {
  const qs = sanitizePersonQuestions([
    { label: 'Full name', type: 'text', required: true },
    { label: 'Passport no.', type: 'text', required: true },
    { label: 'Meal', type: 'choice', options: ['Veg', 'Non-veg'] },
    { label: 'Sign here', type: 'consent' }, // not allowed per person: becomes a plain text question
    { label: 'Photo', type: 'file' },
  ]);

  it('keeps only plain question types', () => {
    expect(qs.map((q) => q.type)).toEqual(['text', 'text', 'choice', 'text', 'text']);
    expect(qs[0].id).toMatch(/^[a-f0-9]{10}$/);
  });
  it('is empty when the seller asks nothing', () => {
    expect(sanitizePersonQuestions(undefined)).toEqual([]);
    expect(personDetailsFor([], [{ x: 'y' }], 3)).toEqual([]);
  });
  it('returns one block of answers per person', () => {
    const [a, b] = [qs[0].id, qs[1].id];
    const out = personDetailsFor(qs.slice(0, 2), [{ [a]: 'Ali', [b]: 'AB1' }, { [a]: 'Sara', [b]: 'CD2' }], 2);
    expect(out).toHaveLength(2);
    expect(out[1].answers.map((x) => x.answer)).toEqual(['Sara', 'CD2']);
  });
  it('names the person when a required answer is missing', () => {
    const [a, b] = [qs[0].id, qs[1].id];
    expect(() => personDetailsFor(qs.slice(0, 2), [{ [a]: 'Ali', [b]: 'AB1' }, { [a]: 'Sara' }], 2)).toThrow(/Person 2/);
    expect(() => personDetailsFor(qs.slice(0, 2), undefined, 1)).toThrow(/Person 1/);
  });
  it('lets the seller skip required answers when booking for a client', () => {
    expect(personDetailsFor(qs.slice(0, 2), [], 2, { skipRequired: true })).toHaveLength(2);
  });
  it('rejects a choice that is not on the list', () => {
    const m = qs[2].id;
    expect(() => personDetailsFor([{ ...qs[2], required: false }], [{ [m]: 'Fish' }], 1)).toThrow();
  });
});
