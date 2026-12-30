/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { ContactFormField, validateContactFieldDefs } from '../store-contact/contact-form-fields.util';
import { ReviewFormSettings } from './store-review-settings.util';

/**
 * The seller-built review form: `settings.fields` on a `review_form` section. The built-in parts have fixed ids (the seller
 * renames, reorders and removes them; stars always stay), everything else is a question of the seller's own, checked with the
 * same rules as the contact form. A section without `fields` keeps the form set in Reviews → Customize questions.
 * The web copy (solvexo-web/.../core/reviews/reviewFields.ts) must be kept in step by hand.
 */
export const REVIEW_CORE_IDS = ['rv_rating', 'rv_name', 'rv_contact', 'rv_about', 'rv_comment', 'rv_photos'] as const;
export const REVIEW_CUSTOM_TYPES = ['text', 'textarea', 'number', 'date', 'dropdown', 'radio', 'checkbox'];
export const MAX_REVIEW_FIELDS = 20;

const isCore = (id: string) => (REVIEW_CORE_IDS as readonly string[]).includes(id);

/** Checks the seller's list when the section is saved. */
export function validateReviewFields(input: unknown): void {
  if (!Array.isArray(input)) throw new BadRequestException('settings.fields must be a list');
  if (input.length > MAX_REVIEW_FIELDS) throw new BadRequestException(`A review form can have at most ${MAX_REVIEW_FIELDS} fields`);
  validateContactFieldDefs(input);
  if (!input.some((f: any) => f.id === 'rv_rating')) throw new BadRequestException('The star rating cannot be removed from a review form');
  for (const f of input as ContactFormField[]) {
    if (!isCore(f.id) && !REVIEW_CUSTOM_TYPES.includes(f.type)) throw new BadRequestException(`"${f.label}": this kind of field is not available on a review form`);
    if (f.showIf !== undefined) throw new BadRequestException('A review form field cannot depend on another field');
  }
}

export interface AppliedReviewFields {
  form: ReviewFormSettings;
  custom: ContactFormField[];
  nameRequired: boolean;
  contactRequired: boolean;
  aboutRequired: boolean;
  photosRequired: boolean;
}

/** The rules a submission is checked against when the seller built the form. The contact kind and texts stay the popup's. */
export function applyReviewFields(saved: ReviewFormSettings, fields: ContactFormField[]): AppliedReviewFields {
  const core = (id: string) => fields.find((f) => f.id === id);
  const comment = core('rv_comment');
  return {
    form: { ...saved, askComment: !!comment, commentRequired: !!comment?.required, askPhotos: !!core('rv_photos'), askProduct: !!core('rv_about'), extraQuestions: [] },
    custom: fields.filter((f) => !isCore(f.id)),
    nameRequired: !!core('rv_name')?.required,
    contactRequired: !!core('rv_contact')?.required,
    aboutRequired: !!core('rv_about')?.required,
    photosRequired: !!core('rv_photos')?.required,
  };
}
