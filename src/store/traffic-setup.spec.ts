import { buildTrafficSetup, TRAFFIC_STEP_ORDER, type TrafficFacts } from './traffic-setup';

const empty: TrafficFacts = {
  seoWritten: false,
  searchConsoleConnected: false,
  pixelConfigured: false,
  signupFormOn: false,
  subscribers: 0,
  campaignsSent: 0,
  activeDiscounts: 0,
  reviewEmailsOn: false,
};

describe('buildTrafficSetup', () => {
  it('a new store has nothing done, in the planned order', () => {
    const r = buildTrafficSetup(empty);
    expect(r.steps.map(s => s.id)).toEqual(TRAFFIC_STEP_ORDER);
    expect(r.doneCount).toBe(0);
    expect(r.total).toBe(8);
    expect(r.steps.every(s => s.done === false)).toBe(true);
  });

  it('marks only the steps whose real fact is true', () => {
    const r = buildTrafficSetup({ ...empty, seoWritten: true, pixelConfigured: true, subscribers: 12 });
    const done = r.steps.filter(s => s.done).map(s => s.id);
    expect(done).toEqual(['seo_basics', 'pixel', 'first_subscribers']);
    expect(r.doneCount).toBe(3);
    expect(r.steps.find(s => s.id === 'first_subscribers')?.count).toBe(12);
  });

  it('counts are never negative or fractional, and bad numbers do not count as done', () => {
    const r = buildTrafficSetup({ ...empty, subscribers: -3, campaignsSent: 2.9, activeDiscounts: Number.NaN });
    expect(r.steps.find(s => s.id === 'first_subscribers')).toMatchObject({ done: false, count: 0 });
    expect(r.steps.find(s => s.id === 'first_campaign')).toMatchObject({ done: true, count: 2 });
    expect(r.steps.find(s => s.id === 'first_discount')).toMatchObject({ done: false, count: 0 });
  });

  it('everything true gives all steps done', () => {
    const r = buildTrafficSetup({
      seoWritten: true, searchConsoleConnected: true, pixelConfigured: true, signupFormOn: true,
      subscribers: 1, campaignsSent: 1, activeDiscounts: 1, reviewEmailsOn: true,
    });
    expect(r.doneCount).toBe(r.total);
  });
});
