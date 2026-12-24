/* eslint-disable prettier/prettier */
import { validateSectionSettings } from './section-settings.validator';

const msg = (fn: () => unknown): string => { try { fn(); return ''; } catch (e: any) { return String(e?.message ?? e); } };

describe('review sections: settings are checked', () => {
  it('the review form accepts a heading and an intro, and refuses a huge intro (text fields never go below 1000 characters)', () => {
    expect(msg(() => validateSectionSettings('review_form' as any, { heading: 'Tell us', intro: 'It takes a minute' }))).toBe('');
    expect(msg(() => validateSectionSettings('review_form' as any, { intro: 'x'.repeat(1001) }))).toContain('intro');
  });

  it('customer reviews accepts the documented options', () => {
    expect(msg(() => validateSectionSettings('customer_reviews' as any, { source: 'all', kind: 'store', minRating: 4, limit: 12, layout: 'list', showSummary: true, showVerified: false, showProduct: true, showDate: true, showReply: true }))).toBe('');
    expect(msg(() => validateSectionSettings('customer_reviews' as any, {}))).toBe('');
  });

  it('customer reviews refuses values outside the options', () => {
    expect(msg(() => validateSectionSettings('customer_reviews' as any, { source: 'everyone' }))).toContain('source');
    expect(msg(() => validateSectionSettings('customer_reviews' as any, { kind: 'x' }))).toContain('kind');
    expect(msg(() => validateSectionSettings('customer_reviews' as any, { layout: 'slider' }))).toContain('layout');
    expect(msg(() => validateSectionSettings('customer_reviews' as any, { minRating: 0 }))).toContain('minRating');
    expect(msg(() => validateSectionSettings('customer_reviews' as any, { minRating: 4.5 }))).toContain('minRating');
    expect(msg(() => validateSectionSettings('customer_reviews' as any, { limit: 25 }))).toContain('limit');
    expect(msg(() => validateSectionSettings('customer_reviews' as any, { showReply: 'yes' }))).toContain('showReply');
  });
});
