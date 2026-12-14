import { BadRequestException } from '@nestjs/common';

/**
 * Settings of the "Contact info" card (address / phone / email / hours / social icons) and of the form's own look.
 * Shared by the `contact_info` section and by the `contact_form` section (info card beside the form).
 * Every key is optional: a missing key means "use the theme's own look". The web copy of the key list lives in
 * solvexo-web/.../storefront-themes/core/contact/contactCard.ts and must be kept in step by hand.
 */
export const INFO_ITEM_KINDS = ['address', 'phone', 'email', 'hours', 'website', 'custom'] as const;
export const CARD_SHADOWS = ['none', 'soft', 'strong'] as const;
export const SOCIAL_SHAPES = ['circle', 'rounded', 'plain'] as const;
export const SOCIAL_COLORS = ['brand', 'custom'] as const;
export const INFO_POSITIONS = ['left', 'right'] as const;
export const ICON_STYLES = ['plain', 'square', 'circle'] as const;
export const LAYOUT_ALIGNS = ['stretch', 'start', 'center', 'end'] as const;

const bad = (msg: string): never => { throw new BadRequestException(msg); };

function hex(v: unknown, key: string): void {
  if (v === undefined || v === null || v === '') return;
  if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) bad(`settings.${key} must be a #RRGGBB colour`);
}
function range(v: unknown, lo: number, hi: number, key: string): void {
  if (v === undefined || v === null) return;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) bad(`settings.${key} must be a number from ${lo} to ${hi}`);
}
function flag(v: unknown, key: string): void {
  if (v !== undefined && v !== null && typeof v !== 'boolean') bad(`settings.${key} must be true or false`);
}
function oneOf(v: unknown, allowed: readonly string[], key: string): void {
  if (v === undefined || v === null || v === '') return;
  if (typeof v !== 'string' || !allowed.includes(v)) bad(`settings.${key} must be one of: ${allowed.join(', ')}`);
}
function text(v: unknown, max: number, key: string): void {
  if (v === undefined || v === null) return;
  if (typeof v !== 'string' || v.length > max) bad(`settings.${key} must be text up to ${max} characters`);
}

/** The info card itself: texts, social icons and the card's look. */
export function validateContactCardSettings(s: Record<string, any>): void {
  text(s.cardHeading, 80, 'cardHeading');
  text(s.cardText, 600, 'cardText');
  text(s.cardEyebrow, 60, 'cardEyebrow');
  text(s.formEyebrow, 60, 'formEyebrow');
  text(s.formHeading, 80, 'formHeading');
  hex(s.eyebrowColor, 'eyebrowColor');
  flag(s.showSocial, 'showSocial');
  flag(s.showIcons, 'showIcons');
  flag(s.socialFilled, 'socialFilled');
  oneOf(s.socialShape, SOCIAL_SHAPES, 'socialShape');
  oneOf(s.socialColor, SOCIAL_COLORS, 'socialColor');
  hex(s.socialCustomColor, 'socialCustomColor');
  range(s.socialSize, 12, 200, 'socialSize');
  hex(s.iconColor, 'iconColor');
  hex(s.cardBg, 'cardBg');
  hex(s.cardTextColor, 'cardTextColor');
  hex(s.cardBorderColor, 'cardBorderColor');
  range(s.cardBorderWidth, 0, 40, 'cardBorderWidth');
  range(s.cardRadius, 0, 300, 'cardRadius');
  range(s.cardPadding, 0, 300, 'cardPadding');
  range(s.cardHeadingSize, 8, 200, 'cardHeadingSize');
  range(s.formHeadingSize, 8, 200, 'formHeadingSize');
  range(s.eyebrowSize, 8, 80, 'eyebrowSize');
  range(s.eyebrowWeight, 100, 900, 'eyebrowWeight');
  range(s.eyebrowTracking, 0, 30, 'eyebrowTracking');
  flag(s.eyebrowUpper, 'eyebrowUpper');
  hex(s.cardHeadingColor, 'cardHeadingColor');
  range(s.cardHeadingWeight, 100, 900, 'cardHeadingWeight');
  range(s.cardTextSize, 8, 80, 'cardTextSize');
  range(s.itemValueSize, 8, 80, 'itemValueSize');
  range(s.itemLabelSize, 8, 60, 'itemLabelSize');
  range(s.itemGap, 0, 120, 'itemGap');
  flag(s.showDividers, 'showDividers');
  hex(s.dividerColor, 'dividerColor');
  range(s.dividerWidth, 1, 20, 'dividerWidth');
  oneOf(s.iconStyle, ICON_STYLES, 'iconStyle');
  range(s.iconSize, 8, 120, 'iconSize');
  hex(s.iconBg, 'iconBg');
  range(s.iconBoxSize, 16, 240, 'iconBoxSize');
  range(s.iconBoxRadius, 0, 120, 'iconBoxRadius');
  oneOf(s.cardShadow, CARD_SHADOWS, 'cardShadow');
}

/** The form's own look and (for a form with an info card) the two-column layout. */
export function validateContactFormLook(s: Record<string, any>): void {
  flag(s.showInfo, 'showInfo');
  oneOf(s.infoPosition, INFO_POSITIONS, 'infoPosition');
  range(s.infoWidth, 10, 90, 'infoWidth');
  oneOf(s.layoutAlign, LAYOUT_ALIGNS, 'layoutAlign');
  range(s.layoutGap, 0, 400, 'layoutGap');
  hex(s.formBg, 'formBg');
  hex(s.formBorderColor, 'formBorderColor');
  range(s.formBorderWidth, 0, 40, 'formBorderWidth');
  range(s.formRadius, 0, 300, 'formRadius');
  range(s.formPadding, 0, 300, 'formPadding');
  hex(s.fieldBg, 'fieldBg');
  hex(s.fieldBorderColor, 'fieldBorderColor');
  range(s.fieldRadius, 0, 300, 'fieldRadius');
  hex(s.labelColor, 'labelColor');
  range(s.labelSize, 8, 48, 'labelSize');
  hex(s.buttonBg, 'buttonBg');
  hex(s.buttonColor, 'buttonColor');
  range(s.buttonRadius, 0, 300, 'buttonRadius');
  flag(s.buttonFull, 'buttonFull');
}

/** One line of the info card. */
export function validateInfoItemBlock(s: Record<string, any>): void {
  oneOf(s.kind, INFO_ITEM_KINDS, 'kind');
  const label = (s.label ?? '') as unknown;
  const value = s.value as unknown;
  if (typeof value !== 'string' || !value.trim()) bad('value is required');
  text(label, 40, 'label');
  text(value, 300, 'value');
  if (s.kind === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value).trim())) bad('email is not a valid address');
  if (s.kind === 'website' && !/^https:\/\//i.test(String(value).trim())) bad('website must start with https://');
}
