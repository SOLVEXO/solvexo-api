/**
 * "Get traffic" setup steps for the dashboard Setup Guide.
 *
 * Solvexo does not send visitors to a store (there is no Shop-app style marketplace), so the seller has to bring
 * them. This list turns the tools that DO exist (SEO, Search Console, pixels, signup form, email, discounts, review
 * emails) into an ordered checklist. Every `done` value is a real fact read from the store's own data, never a
 * claim: if a signal cannot be read, the caller passes `false`/`0`, so a step is only ever shown as done when it is.
 */

export type TrafficStepId =
  | 'seo_basics'
  | 'search_console'
  | 'pixel'
  | 'signup_form'
  | 'first_subscribers'
  | 'first_campaign'
  | 'first_discount'
  | 'review_emails';

/** Real values read from the store's own data. */
export interface TrafficFacts {
  /** The seller wrote a store meta title or description (SEO > Store). */
  seoWritten: boolean;
  /** Google Search Console is connected for this store. */
  searchConsoleConnected: boolean;
  /** At least one ad/analytics id is saved (Meta, GA4, Google Ads, TikTok). */
  pixelConfigured: boolean;
  /** The signup popup is switched on. */
  signupFormOn: boolean;
  /** People who agreed to receive marketing email. */
  subscribers: number;
  /** Email campaigns that were really sent. */
  campaignsSent: number;
  /** Coupons plus automatic discounts that are active. */
  activeDiscounts: number;
  /** The "review request" customer email is switched on. */
  reviewEmailsOn: boolean;
}

export interface TrafficStep {
  id: TrafficStepId;
  done: boolean;
  /** Set for steps where the number is worth showing (e.g. subscribers). */
  count?: number;
}

/** Order = easiest and most useful first. The web app owns the wording, icons and where each button goes. */
export const TRAFFIC_STEP_ORDER: TrafficStepId[] = [
  'seo_basics',
  'search_console',
  'pixel',
  'signup_form',
  'first_subscribers',
  'first_campaign',
  'first_discount',
  'review_emails',
];

const toCount = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

export function buildTrafficSetup(facts: TrafficFacts): { steps: TrafficStep[]; doneCount: number; total: number } {
  const subscribers = toCount(facts.subscribers);
  const campaignsSent = toCount(facts.campaignsSent);
  const activeDiscounts = toCount(facts.activeDiscounts);
  const byId: Record<TrafficStepId, TrafficStep> = {
    seo_basics: { id: 'seo_basics', done: facts.seoWritten === true },
    search_console: { id: 'search_console', done: facts.searchConsoleConnected === true },
    pixel: { id: 'pixel', done: facts.pixelConfigured === true },
    signup_form: { id: 'signup_form', done: facts.signupFormOn === true },
    first_subscribers: { id: 'first_subscribers', done: subscribers > 0, count: subscribers },
    first_campaign: { id: 'first_campaign', done: campaignsSent > 0, count: campaignsSent },
    first_discount: { id: 'first_discount', done: activeDiscounts > 0, count: activeDiscounts },
    review_emails: { id: 'review_emails', done: facts.reviewEmailsOn === true },
  };
  const steps = TRAFFIC_STEP_ORDER.map(id => byId[id]);
  return { steps, doneCount: steps.filter(s => s.done).length, total: steps.length };
}
