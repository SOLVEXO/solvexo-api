import { descriptionFromSections } from './page-text.util';

describe('descriptionFromSections', () => {
  it('uses the first paragraphs of a rich text section', () => {
    const sections = [{ type: 'rich_text', settings: {}, blocks: [
      { type: 'heading', settings: { text: 'Who we are' } },
      { type: 'paragraph', settings: { text: '<p>We are a family run <b>pet shop</b> in Lahore.</p>' } },
    ] }];
    expect(descriptionFromSections(sections)).toBe('We are a family run pet shop in Lahore.');
  });

  it('cuts long text to the limit', () => {
    const long = 'word '.repeat(100);
    const out = descriptionFromSections([{ type: 'rich_text', blocks: [{ type: 'paragraph', settings: { text: long } }] }], 60);
    expect(out.length).toBeLessThanOrEqual(60);
    expect(out.endsWith('…')).toBe(true);
  });

  it('skips hidden sections and too-short text', () => {
    const sections = [
      { type: 'rich_text', enabled: false, blocks: [{ type: 'paragraph', settings: { text: 'This hidden text must never be used.' } }] },
      { type: 'rich_text', blocks: [{ type: 'paragraph', settings: { text: 'Hi' } }] },
      { type: 'image_with_text', settings: { text: 'Fresh groceries delivered to your door every morning.' } },
    ];
    expect(descriptionFromSections(sections)).toBe('Fresh groceries delivered to your door every morning.');
  });

  it('returns an empty string for a page with no text', () => {
    expect(descriptionFromSections([])).toBe('');
    expect(descriptionFromSections(null)).toBe('');
    expect(descriptionFromSections([{ type: 'hero', settings: {} }])).toBe('');
  });
});
