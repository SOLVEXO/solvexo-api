import { normalizeBulletList, normalizeItinerary } from './tour-content.util';

describe('tour content', () => {
  it('keeps filled itinerary days, drops empty rows, trims long text', () => {
    const out = normalizeItinerary([{ title: ' Day 1 ', text: 'Arrive' }, { title: '', text: '' }, { title: 'x'.repeat(200), text: 'y'.repeat(3000) }]);
    expect(out.length).toBe(2);
    expect(out[0]).toEqual({ title: 'Day 1', text: 'Arrive' });
    expect(out[1].title.length).toBe(80);
    expect(out[1].text.length).toBe(1500);
  });
  it('caps days and ignores bad input', () => {
    expect(normalizeItinerary(Array.from({ length: 50 }, (_, i) => ({ title: `D${i}`, text: '' }))).length).toBe(30);
    expect(normalizeItinerary('nope')).toEqual([]);
  });
  it('lists: unique, trimmed, at most 20', () => {
    expect(normalizeBulletList(['Hotel', 'Hotel', '  Meals  ', ''])).toEqual(['Hotel', 'Meals']);
    expect(normalizeBulletList(Array.from({ length: 40 }, (_, i) => `i${i}`)).length).toBe(20);
    expect(normalizeBulletList(null)).toEqual([]);
  });
});
