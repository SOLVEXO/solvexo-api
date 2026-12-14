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
  flag(s.showSocial, 'showSocial');
  flag(s.showIcons, 'showIcons');
  flag(s.socialFilled, 'socialFilled');
  oneOf(s.socialShape, SOCIAL_SHAPES, 'socialShape');
  oneOf(s.socialColor, SOCIAL_COLORS, 'socialColor');
  hex(s.socialCustomColor, 'socialCustomColor');
  range(s.socialSize, 24, 72, 'socialSize');
  hex(s.iconColor, 'iconColor');
  hex(s.cardBg, 'cardBg');
  hex(s.cardTextColor, 'cardTextColor');
  hex(s.cardBorderColor, 'cardBorderColor');
  range(s.cardBorderWidth, 0, 8, 'cardBorderWidth');
  range(s.cardRadius, 0, 60, 'cardRadius');
  range(s.cardPadding, 0, 80, 'cardPadding');
  range(s.cardHeadingSize, 14, 60, 'cardHeadingSize');
  oneOf(s.cardShadow, CARD_SHADOWS, 'cardShadow');
}

/** The form's own look and (for a form with an info card) the two-column layout. */
export function validateContactFormLook(s: Record<string, any>): void {
  flag(s.showInfo, 'showInfo');
  oneOf(s.infoPosition, INFO_POSITIONS, 'infoPosition');
  range(s.infoWidth, 25, 60, 'infoWidth');
  range(s.layoutGap, 0, 80, 'layoutGap');
  hex(s.formBg, 'formBg');
  hex(s.formBorderColor, 'formBorderColor');
  range(s.formBorderWidth, 0, 8, 'formBorderWidth');
  range(s.formRadius, 0, 60, 'formRadius');
  range(s.formPadding, 0, 80, 'formPadding');
  hex(s.fieldBg, 'fieldBg');
  hex(s.fieldBorderColor, 'fieldBorderColor');
  range(s.fieldRadius, 0, 40, 'fieldRadius');
  hex(s.labelColor, 'labelColor');
  range(s.labelSize, 11, 20, 'labelSize');
  hex(s.buttonBg, 'buttonBg');
  hex(s.buttonColor, 'buttonColor');
  range(s.buttonRadius, 0, 40, 'buttonRadius');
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
