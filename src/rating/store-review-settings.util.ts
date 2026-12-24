/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';

/**
 * What the seller can change on the review-link form. Anything that protects the seller from spam is NOT here on purpose:
 * a contact (email or phone) is always asked and the honeypot / limits always run, whatever the seller chooses.
 */
export const CONTACT_MODES = ['email', 'phone', 'either'] as const;
export type ContactMode = (typeof CONTACT_MODES)[number];

export interface ExtraQuestion { id: string; label: string; required: boolean }

export interface ReviewFormSettings {
  enabled: boolean;
  contactMode: ContactMode;
  askComment: boolean;
  commentRequired: boolean;
  askPhotos: boolean;
  askProduct: boolean;
  extraQuestions: ExtraQuestion[];
  buttonText: string;
  thankYouTitle: string;
  thankYouText: string;
  redirectUrl: string;
}

export const MAX_EXTRA_QUESTIONS = 5;

export const DEFAULT_REVIEW_FORM: ReviewFormSettings = {
  enabled: true,
  contactMode: 'either',
  askComment: true,
  commentRequired: false,
  askPhotos: true,
  askProduct: true,
  extraQuestions: [],
  buttonText: 'Submit review',
  thankYouTitle: 'Thank you!',
  thankYouText: 'Your review was sent. It will appear on our site once the store has approved it.',
  redirectUrl: '',
};

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** The only addresses a store may send a reviewer on to: a plain https link without credentials. */
export function normalizeRedirectUrl(v: unknown): string {
  const s = text(v, 500);
  if (!s) return '';
  let u: URL;
  try { u = new URL(s); } catch { throw new BadRequestException('The link after sending must be a full web address (https://...)'); }
  if (u.protocol !== 'https:' || u.username || u.password) throw new BadRequestException('The link after sending must start with https://');
  return u.toString();
}

function normalizeQuestions(v: unknown): ExtraQuestion[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new BadRequestException('Questions must be a list');
  if (v.length > MAX_EXTRA_QUESTIONS) throw new BadRequestException(`You can add up to ${MAX_EXTRA_QUESTIONS} extra questions`);
  const seen = new Set<string>();
  const out: ExtraQuestion[] = [];
  for (const raw of v) {
    const label = text(raw?.label, 120);
    if (!label) throw new BadRequestException('Every extra question needs a text');
    let id = text(raw?.id, 24).replace(/[^a-zA-Z0-9_-]/g, '');
    if (!id || seen.has(id)) id = `q${out.length + 1}${Math.random().toString(36).slice(2, 6)}`;
    seen.add(id);
    out.push({ id, label, required: !!raw?.required });
  }
  return out;
}

/** The saved settings merged over the defaults (a store that never saved gets the defaults). Never throws. */
export function resolveReviewForm(saved: Partial<ReviewFormSettings> | null | undefined): ReviewFormSettings {
  const s: any = saved ?? {};
  const d = DEFAULT_REVIEW_FORM;
  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : d.enabled,
    contactMode: (CONTACT_MODES as readonly string[]).includes(s.contactMode) ? s.contactMode : d.contactMode,
    askComment: typeof s.askComment === 'boolean' ? s.askComment : d.askComment,
    commentRequired: typeof s.commentRequired === 'boolean' ? s.commentRequired : d.commentRequired,
    askPhotos: typeof s.askPhotos === 'boolean' ? s.askPhotos : d.askPhotos,
    askProduct: typeof s.askProduct === 'boolean' ? s.askProduct : d.askProduct,
    extraQuestions: Array.isArray(s.extraQuestions) ? s.extraQuestions.slice(0, MAX_EXTRA_QUESTIONS).map((q: any) => ({ id: String(q.id), label: String(q.label), required: !!q.required })) : d.extraQuestions,
    buttonText: text(s.buttonText, 30) || d.buttonText,
    thankYouTitle: text(s.thankYouTitle, 80) || d.thankYouTitle,
    thankYouText: text(s.thankYouText, 300) || d.thankYouText,
    redirectUrl: typeof s.redirectUrl === 'string' ? s.redirectUrl : d.redirectUrl,
  };
}

/** Checks a seller's change and returns ONLY the keys that were sent, cleaned (a field never sent is never touched). */
export function validateReviewFormPatch(body: any): Partial<ReviewFormSettings> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('Nothing to save');
  const out: Partial<ReviewFormSettings> = {};
  const bool = (k: keyof ReviewFormSettings) => {
    if (body[k] === undefined) return;
    if (typeof body[k] !== 'boolean') throw new BadRequestException(`${String(k)} must be true or false`);
    (out as any)[k] = body[k];
  };
  bool('enabled'); bool('askComment'); bool('commentRequired'); bool('askPhotos'); bool('askProduct');
  if (body.contactMode !== undefined) {
    if (!(CONTACT_MODES as readonly string[]).includes(body.contactMode)) throw new BadRequestException('Choose email, phone or either');
    out.contactMode = body.contactMode;
  }
  if (body.extraQuestions !== undefined) out.extraQuestions = normalizeQuestions(body.extraQuestions);
  if (body.buttonText !== undefined) {
    const t = text(body.buttonText, 30);
    if (!t) throw new BadRequestException('The button needs a text');
    out.buttonText = t;
  }
  if (body.thankYouTitle !== undefined) out.thankYouTitle = text(body.thankYouTitle, 80);
  if (body.thankYouText !== undefined) out.thankYouText = text(body.thankYouText, 300);
  if (body.redirectUrl !== undefined) out.redirectUrl = normalizeRedirectUrl(body.redirectUrl);
  if (out.commentRequired && out.askComment === false) throw new BadRequestException('A required comment must be asked');
  return out;
}
