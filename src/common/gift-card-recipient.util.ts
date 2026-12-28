import { BadRequestException } from '@nestjs/common';

/** "Send as a gift": who gets the card, with what note, and when (YYYY-MM-DD; null = as soon as the order is paid). */
export interface GiftRecipient {
  recipientEmail: string;
  recipientName: string | null;
  message: string | null;
  sendOn: string | null;
}

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const DAY = 24 * 3600 * 1000;

/** Validates what the buyer typed; null when the card is for themselves. */
export function normalizeGiftRecipient(input: any, now = new Date()): GiftRecipient | null {
  if (!input || !String(input.recipientEmail ?? '').trim()) return null;
  const email = String(input.recipientEmail).trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) throw new BadRequestException('Enter a valid recipient email address');
  const text = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max) || null;

  let sendOn: string | null = null;
  if (input.sendOn) {
    const raw = String(input.sendOn).slice(0, 10);
    const day = new Date(`${raw}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || isNaN(day.getTime())) throw new BadRequestException('Choose a valid delivery date');
    const today = new Date(now); today.setUTCHours(0, 0, 0, 0);
    // One day of slack: the buyer picks a date in their own time zone.
    if (day.getTime() < today.getTime() - DAY) throw new BadRequestException('The delivery date cannot be in the past');
    if (day.getTime() > today.getTime() + 366 * DAY) throw new BadRequestException('The delivery date can be at most one year from today');
    sendOn = raw;
  }
  return { recipientEmail: email, recipientName: text(input.recipientName, 80), message: text(input.message, 480), sendOn };
}

export const sameRecipient = (a: any, b: any) => JSON.stringify(a ? [a.recipientEmail, a.recipientName, a.message, a.sendOn] : null)
  === JSON.stringify(b ? [b.recipientEmail, b.recipientName, b.message, b.sendOn] : null);
