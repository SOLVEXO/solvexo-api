/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { assertReviewMedia } from './review-media.util';
import { ReviewFormSettings } from './store-review-settings.util';

/** In the form's "about" list a service is told apart from a product by this prefix on its id. */
export const SERVICE_CHOICE_PREFIX = 'svc_';
const ABOUT_ID = /^(svc_)?[a-f0-9]{24}$/i;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** An email in lower case, or a phone as its digits (with a leading + kept) — the same person always gets the same key. */
export function normalizeContact(raw: unknown): { kind: 'email' | 'phone'; value: string; key: string } | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || s.length > 120) return null;
  if (s.includes('@')) {
    const email = s.toLowerCase();
    return EMAIL.test(email) ? { kind: 'email', value: email, key: `e:${email}` } : null;
  }
  if (!/^\+?[\d\s().-]{7,25}$/.test(s)) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return { kind: 'phone', value: `${s.startsWith('+') ? '+' : ''}${digits}`, key: `p:${digits}` };
}

/** A review photo must be one this store's own form uploaded: our image host, under this store's review folder. */
export function isOwnReviewMedia(url: string, storeId: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  const hostOk = u.protocol === 'https:' && (u.hostname === 'res.cloudinary.com' || (process.env.NODE_ENV !== 'production' && u.hostname === 'dev-upload.invalid'));
  return hostOk && u.pathname.includes(`/${reviewUploadFolder(storeId)}/`);
}

export const reviewUploadFolder = (storeId: string) => `uploads/review-link/${storeId}`;

export interface ReviewSubmission {
  name?: unknown; contact?: unknown; rating?: unknown; comment?: unknown; productId?: unknown;
  media?: unknown; answers?: unknown;
}

export interface CleanSubmission {
  name: string;
  contact: { kind: 'email' | 'phone'; value: string; key: string } | null;
  rating: number;
  comment: string;
  productId: string | null;
  media: string[];
  extraAnswers: { question: string; answer: string }[];
}

/** Validates what a visitor sent against the seller's own form settings. `fromOrder`: the order link already proves who it is. */
export function cleanSubmission(input: ReviewSubmission, form: ReviewFormSettings, storeId: string, fromOrder: { buyerName?: string } | null, needs: { name?: boolean; contact?: boolean } = {}): CleanSubmission {
  const rating = Number(input.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new BadRequestException('Please choose 1 to 5 stars');

  let name = typeof input.name === 'string' ? input.name.trim().slice(0, 60) : '';
  if (!name && fromOrder?.buyerName) name = fromOrder.buyerName.slice(0, 60);
  if (!name && needs.name !== false) throw new BadRequestException('Please write your name');
  if (!name) name = 'Customer'; // the seller's form does not ask for (or require) a name

  let contact: CleanSubmission['contact'] = null;
  const typedContact = typeof input.contact === 'string' && !!input.contact.trim();
  if (!fromOrder && (needs.contact !== false || typedContact)) {
    contact = normalizeContact(input.contact);
    if (!contact) throw new BadRequestException(form.contactMode === 'phone' ? 'Enter a valid phone number' : form.contactMode === 'email' ? 'Enter a valid email address' : 'Enter a valid email address or phone number');
    if (form.contactMode === 'email' && contact.kind !== 'email') throw new BadRequestException('Enter a valid email address');
    if (form.contactMode === 'phone' && contact.kind !== 'phone') throw new BadRequestException('Enter a valid phone number');
  }

  let comment = typeof input.comment === 'string' ? input.comment.trim().slice(0, 2000) : '';
  if (!form.askComment) comment = '';
  if (form.askComment && form.commentRequired && !comment) throw new BadRequestException('Please write a few words about your experience');

  let media: string[] = [];
  if (input.media !== undefined && input.media !== null) {
    if (!form.askPhotos) throw new BadRequestException('Photos are not accepted on this form');
    assertReviewMedia(input.media as any);
    media = (input.media as string[]).map((m) => m.trim());
    if (media.some((m) => !isOwnReviewMedia(m, storeId))) throw new BadRequestException('Please upload your photos again');
  }

  const productId = typeof input.productId === 'string' && ABOUT_ID.test(input.productId) ? input.productId : null;
  if (typeof input.productId === 'string' && input.productId && !productId) throw new BadRequestException('Choose a product from the list');

  const given: Record<string, string> = {};
  if (Array.isArray(input.answers)) {
    for (const a of input.answers.slice(0, 20)) {
      if (a && typeof a.questionId === 'string' && typeof a.value === 'string') given[a.questionId] = a.value.trim().slice(0, 500);
    }
  }
  const extraAnswers: CleanSubmission['extraAnswers'] = [];
  for (const q of form.extraQuestions) {
    const v = given[q.id] ?? '';
    if (!v && q.required) throw new BadRequestException(`Please answer: ${q.label}`);
    if (v) extraAnswers.push({ question: q.label, answer: v });
  }

  return { name, contact, rating, comment, productId, media, extraAnswers };
}
