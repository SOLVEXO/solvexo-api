/* eslint-disable prettier/prettier */
import { BOOKING_EMAIL_TEXTS } from './customer-email-locales-bookings';
import { CUSTOMER_EMAIL_CATALOG, CUSTOMER_EMAIL_SAMPLE_VARS, type CustomerEmailEvent } from './customer-email-events';

const EVENTS: CustomerEmailEvent[] = ['booking_advance_requested', 'booking_advance_rejected', 'booking_advance_expired', 'booking_run_confirmed', 'booking_balance_reminder'];
const tags = (t: string) => [...t.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]);

describe('advance / balance e-mails', () => {
  it('English text only uses declared tags, every tag has a sample, and the link is in the body', () => {
    for (const ev of EVENTS) {
      const def = CUSTOMER_EMAIL_CATALOG[ev];
      const allowed = new Set(def.variables);
      for (const tag of [...tags(def.defaultSubject), ...tags(def.defaultBody)]) {
        if (!allowed.has(tag)) throw new Error(`${ev} uses undeclared {{${tag}}}`);
      }
      for (const v of def.variables) if (!['storeName', 'customerName'].includes(v) && !(v in CUSTOMER_EMAIL_SAMPLE_VARS)) throw new Error(`${ev}: no sample for ${v}`);
      expect(tags(def.defaultBody).includes('bookingUrl')).toBe(true);
    }
  });
  it('Urdu text uses the same tags as the English one', () => {
    for (const ev of EVENTS) {
      const t = BOOKING_EMAIL_TEXTS.ur[ev]!;
      expect(!!t).toBe(true);
      const allowed = new Set(CUSTOMER_EMAIL_CATALOG[ev].variables);
      for (const tag of [...tags(t.subject), ...tags(t.body)]) {
        if (!allowed.has(tag)) throw new Error(`ur/${ev} uses undeclared {{${tag}}}`);
      }
      expect(tags(t.body).includes('bookingUrl')).toBe(true);
    }
  });
});
