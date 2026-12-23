/* eslint-disable prettier/prettier */
import { plainText, truncate } from './seo-resolution.service';

/**
 * A page the seller built from sections has no description field filled in most of the time. Instead of the useless "About Us – Store",
 * the description is the first real sentence(s) of the page's own text (rich text paragraphs, then a section's own text/description).
 * Pure: takes the stored sections, returns plain text cut to `max` characters, or '' when the page has no text at all.
 */
export function descriptionFromSections(sections: unknown, max = 160): string {
  if (!Array.isArray(sections)) return '';
  for (const section of sections as any[]) {
    if (!section || typeof section !== 'object') continue;
    if (section.enabled === false || section.isActive === false || section.visible === false) continue;
    const blocks: any[] = Array.isArray(section.blocks) ? section.blocks : [];
    const fromBlocks = blocks
      .filter((b) => b && (b.type === 'paragraph' || b.type === 'text'))
      .map((b) => plainText(b.settings?.text ?? b.settings?.content ?? ''))
      .filter(Boolean)
      .join(' ');
    const s = section.settings ?? {};
    const own = plainText(s.text ?? s.content ?? s.body ?? s.description ?? s.subheading ?? s.subtitle ?? '');
    const text = (fromBlocks || own).trim();
    if (text.length >= 20) return truncate(text, max);
  }
  return '';
}
