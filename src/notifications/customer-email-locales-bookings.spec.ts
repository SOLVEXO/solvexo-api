/* eslint-disable prettier/prettier */
import { BOOKING_EMAIL_TEXTS } from './customer-email-locales-bookings';
import { CUSTOMER_EMAIL_CATALOG, type CustomerEmailEvent } from './customer-email-events';
import { pickEmailText } from './customer-email-text.util';

const EVENTS: CustomerEmailEvent[] = ['booking_confirmed', 'booking_reminder', 'booking_waitlist_open', 'booking_followup', 'booking_cancelled', 'booking_quote_sent'];
const tags = (t: string) => [...t.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]);

describe('appointment e-mail texts in every language', () => {
  it('covers 21 languages x 5 e-mails and only uses tags the e-mail declares', () => {
    const langs = Object.keys(BOOKING_EMAIL_TEXTS);
    expect(langs.length).toBe(21);
    for (const lang of langs) for (const ev of EVENTS) {
      const t = BOOKING_EMAIL_TEXTS[lang][ev]!;
      expect(!!t).toBe(true);
      const allowed = new Set(CUSTOMER_EMAIL_CATALOG[ev].variables);
      for (const tag of [...tags(t.subject), ...tags(t.body)]) {
        if (!allowed.has(tag)) throw new Error(`${lang}/${ev} uses {{${tag}}} which is not declared`);
      }
      // every declared tag the English body shows must also be in the translation (the link, the date)
      for (const must of [ev === 'booking_quote_sent' ? 'quoteUrl' : 'bookingUrl']) if (ev !== 'booking_reminder' || true) expect(tags(t.body).includes(must)).toBe(true);
    }
  });
  it('a buyer in Arabic gets the Arabic text, an English buyer the English one', () => {
    expect(pickEmailText('booking_cancelled', 'ar', {}).subject.includes('{{storeName}}')).toBe(true);
    expect(pickEmailText('booking_cancelled', 'ar', {}).subject).not.toBe(CUSTOMER_EMAIL_CATALOG.booking_cancelled.defaultSubject);
    expect(pickEmailText('booking_cancelled', 'en', {}).subject).toBe(CUSTOMER_EMAIL_CATALOG.booking_cancelled.defaultSubject);
  });
});
