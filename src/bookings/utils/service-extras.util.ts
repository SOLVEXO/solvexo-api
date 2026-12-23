/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { normalizeIntakeAnswer } from './intake-file.util';

/** Questions a customer answers while booking (patient age, hair length, what is wrong...). */
export interface ServiceQuestion { id: string; label: string; type: 'text' | 'longtext' | 'choice' | 'yesno' | 'consent' | 'file'; required: boolean; options: string[]; /** An ID number (CNIC, passport): hidden from limited staff and deleted after the trip. */ sensitive?: boolean }
/** A paid extra the customer can add to a booking (wash, test, express). */
export interface ServiceAddon { id: string; name: string; price: number }
/** `signedAt` is set for a consent question: the customer typed their full name as a signature. */
export interface BookingAnswer { questionId: string; label: string; answer: string; signedAt?: string; sensitive?: boolean; erased?: boolean }

const TYPES = ['text', 'longtext', 'choice', 'yesno', 'consent', 'file'];
const newId = () => randomBytes(5).toString('hex');
const clip = (v: unknown, n: number) => String(v ?? '').trim().slice(0, n);

export function sanitizeQuestions(raw: unknown): ServiceQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: ServiceQuestion[] = [];
  for (const q of raw.slice(0, 8)) {
    const label = clip(q?.label, 120);
    if (!label) continue;
    const type = TYPES.includes(q?.type) ? q.type : 'text';
    const options = type === 'choice' ? (Array.isArray(q?.options) ? q.options : []).map((o: unknown) => clip(o, 60)).filter(Boolean).slice(0, 10) : [];
    if (type === 'choice' && options.length < 2) throw new BadRequestException(`The question "${label}" needs at least 2 choices.`);
    out.push({ id: /^[a-f0-9]{6,12}$/.test(String(q?.id ?? '')) ? String(q.id) : newId(), label, type: type as ServiceQuestion['type'], required: type === 'consent' ? true : q?.required === true, options, ...(q?.sensitive === true && ['text', 'longtext', 'choice'].includes(type) ? { sensitive: true } : {}) });
  }
  return out;
}

export function sanitizeAddons(raw: unknown): ServiceAddon[] {
  if (!Array.isArray(raw)) return [];
  const out: ServiceAddon[] = [];
  for (const a of raw.slice(0, 10)) {
    const name = clip(a?.name, 60);
    const price = Number(a?.price);
    if (!name) continue;
    if (!(price >= 0) || price > 1_000_000) throw new BadRequestException(`The extra "${name}" needs a price of 0 or more.`);
    out.push({ id: /^[a-f0-9]{6,12}$/.test(String(a?.id ?? '')) ? String(a.id) : newId(), name, price: Math.round(price * 100) / 100 });
  }
  return out;
}

/** Checks the customer's answers against the service's questions (required, valid choice) and snapshots the question text. */
export function answersFor(questions: ServiceQuestion[] | undefined, given: Record<string, unknown> | undefined, opts: { skipRequired?: boolean; storeId?: string } = {}): BookingAnswer[] {
  const out: BookingAnswer[] = [];
  for (const q of questions ?? []) {
    const raw = given?.[q.id];
    if (q.type === 'file') {
      const empty = raw === undefined || raw === null || raw === '' || raw === '[]';
      if (empty) { if (q.required && !opts.skipRequired) throw new BadRequestException(`Please attach a file: ${q.label}`); continue; }
      if (!opts.storeId) throw new BadRequestException('Files cannot be attached here.');
      const files = normalizeIntakeAnswer(opts.storeId, raw);
      if (files.length) out.push({ questionId: q.id, label: q.label, answer: JSON.stringify(files) });
      continue;
    }
    let answer = clip(raw, q.type === 'longtext' ? 1000 : 300);
    if (q.type === 'yesno' && answer && !['yes', 'no'].includes(answer.toLowerCase())) throw new BadRequestException(`Please answer "${q.label}" with yes or no.`);
    if (q.type === 'choice' && answer && !q.options.includes(answer)) throw new BadRequestException(`Please pick one of the choices for "${q.label}".`);
    if (!answer && q.required && !opts.skipRequired) throw new BadRequestException(q.type === 'consent' ? `Please type your full name to agree: ${q.label}` : `Please answer: ${q.label}`);
    if (q.type === 'consent' && answer && answer.length < 2) throw new BadRequestException(`Please type your full name to agree: ${q.label}`);
    if (answer) { if (q.type === 'yesno') answer = answer.toLowerCase(); out.push({ questionId: q.id, label: q.label, answer, ...(q.type === 'consent' ? { signedAt: new Date().toISOString() } : {}), ...(q.sensitive ? { sensitive: true } : {}) }); }
  }
  return out;
}

export function pickAddons(addons: ServiceAddon[] | undefined, ids: unknown): ServiceAddon[] {
  if (!Array.isArray(ids) || !ids.length) return [];
  const chosen = new Set(ids.map(String));
  return (addons ?? []).filter((a) => chosen.has(a.id));
}

/** The amount still owed when a booking is cancelled late or missed: a percent of the price, minus what was already paid. */
export function feeAfterMiss(price: number, feePercent: number, alreadyPaid: number): number {
  const fee = Math.round((price * Math.max(0, Math.min(100, feePercent || 0))) / 100 * 100) / 100;
  return Math.max(0, Math.round((fee - (alreadyPaid || 0)) * 100) / 100);
}
