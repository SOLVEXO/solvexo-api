/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { answersFor, sanitizeQuestions, type BookingAnswer, type ServiceQuestion } from './service-extras.util';

/** What the seller asks about EACH person on a booking (name, age, passport number...). Plain answers only: no files or signatures. */
const PERSON_TYPES = ['text', 'longtext', 'choice', 'yesno'];

/** Same cleaning as the booking questions, but every question is a plain one and the list is capped at 8. */
export function sanitizePersonQuestions(raw: unknown): ServiceQuestion[] {
  const cleaned = sanitizeQuestions(
    (Array.isArray(raw) ? raw : []).map((q: any) => ({ ...q, type: PERSON_TYPES.includes(q?.type) ? q.type : 'text' })),
  );
  return cleaned.filter((q) => PERSON_TYPES.includes(q.type));
}

export interface PersonDetails { answers: BookingAnswer[] }

/**
 * One block of answers per person. `given[i]` is what person i typed ({ questionId: answer }).
 * A required question that is empty fails with the person's number so the customer knows whom to fix.
 */
export function personDetailsFor(
  questions: ServiceQuestion[] | undefined,
  given: unknown,
  people: number,
  opts: { skipRequired?: boolean } = {},
): PersonDetails[] {
  if (!questions?.length) return [];
  const list = Array.isArray(given) ? given : [];
  const out: PersonDetails[] = [];
  for (let i = 0; i < people; i++) {
    const row = list[i] && typeof list[i] === 'object' ? (list[i] as Record<string, unknown>) : {};
    try {
      out.push({ answers: answersFor(questions, row, opts) });
    } catch (e) {
      if (e instanceof BadRequestException) throw new BadRequestException(`Person ${i + 1}: ${e.message}`);
      throw e;
    }
  }
  return out;
}
