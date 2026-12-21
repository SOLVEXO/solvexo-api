/* eslint-disable prettier/prettier */
import { DIGITAL_EMAIL_TEXTS } from './customer-email-locales-digital';
import { CUSTOMER_EMAIL_CATALOG, type CustomerEmailEvent } from './customer-email-events';
import { pickEmailText } from './customer-email-text.util';

const EVENTS: CustomerEmailEvent[] = ['digital_purchase_delivered', 'license_key_issued', 'digital_access_link', 'ticket_issued', 'digital_file_updated', 'membership_welcome', 'membership_renewal_reminder', 'membership_payment_failed', 'membership_grace_period', 'membership_cancelled', 'membership_expired', 'membership_proof_rejected', 'membership_renewal_approved'];
const tags = (t: string) => [...t.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]);

describe('digital e-mail texts in every language', () => {
  it('covers 20 languages x 13 e-mails and only uses declared tags', () => {
    const langs = Object.keys(DIGITAL_EMAIL_TEXTS);
    expect(langs.length).toBe(20);
    for (const lang of langs) for (const ev of EVENTS) {
      const t = DIGITAL_EMAIL_TEXTS[lang][ev]!;
      expect(!!t).toBe(true);
      const allowed = new Set(CUSTOMER_EMAIL_CATALOG[ev].variables);
      for (const tag of [...tags(t.subject), ...tags(t.body)]) {
        if (!allowed.has(tag)) throw new Error(`${lang}/${ev} uses {{${tag}}} which is not declared`);
      }
    }
  });
  it('picks the translated text for a buyer language', () => {
    expect(pickEmailText('membership_cancelled', 'de', {}).subject).not.toBe(CUSTOMER_EMAIL_CATALOG.membership_cancelled.defaultSubject);
    expect(pickEmailText('membership_cancelled', 'en', {}).subject).toBe(CUSTOMER_EMAIL_CATALOG.membership_cancelled.defaultSubject);
  });
});
