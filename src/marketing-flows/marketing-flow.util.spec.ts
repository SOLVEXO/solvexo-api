/* eslint-disable prettier/prettier */
import { normalizeFlowInput, waitMs } from './marketing-flow.util';

const email = (over: any = {}) => ({ type: 'email', subject: 'Hi {{customerName}}', message: 'Welcome to {{storeName}}', ...over });
const base = (steps: any[], over: any = {}) => ({ name: 'Welcome series', trigger: 'subscribed', steps, ...over });
const SEG = '64b7f0f0f0f0f0f0f0f0f0f0';

describe('normalizeFlowInput', () => {
  it('keeps a valid flow and gives every step its own id', () => {
    const out = normalizeFlowInput(base([email(), { type: 'wait', amount: 2, unit: 'days' }, email({ discountCode: ' save10 ', ctaLabel: '' })]));
    expect(out.name).toBe('Welcome series');
    expect(out.steps.length).toBe(3);
    expect(out.steps.every((s) => /^[a-f0-9]{8}$/.test(s.id))).toBe(true);
    expect(new Set(out.steps.map((s) => s.id)).size).toBe(3);
    expect(out.steps[2].discountCode).toBe('SAVE10');
    expect(out.steps[2].ctaLabel).toBe('Shop now');
  });

  it('replaces a duplicated or malformed id instead of trusting it', () => {
    const out = normalizeFlowInput(base([email({ id: 'abcdef12' }), email({ id: 'abcdef12' }), email({ id: '<script>' })]));
    expect(new Set(out.steps.map((s) => s.id)).size).toBe(3);
  });

  it('accepts a condition step and defaults the mode to "in"', () => {
    const out = normalizeFlowInput(base([{ type: 'condition', segmentId: SEG }, email()]));
    expect(out.steps[0].mode).toBe('in');
    expect(normalizeFlowInput(base([{ type: 'condition', segmentId: SEG, mode: 'not_in' }, email()])).steps[0].mode).toBe('not_in');
  });

  it('refuses what cannot work', () => {
    const bad = (x: any) => expect(() => normalizeFlowInput(x)).toThrow();
    bad(null);
    bad(base([email()], { name: '   ' }));
    bad(base([email()], { trigger: 'cart_abandoned' }));
    bad(base([]));
    bad(base([{ type: 'wait', amount: 1, unit: 'days' }]));                    // no email at all
    bad(base([email(), { type: 'wait', amount: 1, unit: 'days' }]));            // ends with a wait
    bad(base([{ type: 'wait', amount: 0, unit: 'days' }, email()]));
    bad(base([{ type: 'wait', amount: 91, unit: 'days' }, email()]));
    bad(base([{ type: 'wait', amount: 721, unit: 'hours' }, email()]));
    bad(base([{ type: 'wait', amount: 1.5, unit: 'days' }, email()]));
    bad(base([{ type: 'wait', amount: 1, unit: 'weeks' }, email()]));
    bad(base([email({ subject: '' })]));
    bad(base([email({ message: '  ' })]));
    bad(base([{ type: 'condition', segmentId: 'nope' }, email()]));
    bad(base([{ type: 'sms', message: 'x' }, email()]));
    bad(base(Array.from({ length: 13 }, () => email())));
    bad(base([...Array.from({ length: 5 }, () => ({ type: 'wait', amount: 90, unit: 'days' })), email()])); // > 1 year of waiting
  });

  it('cuts overlong text instead of storing it', () => {
    const out = normalizeFlowInput(base([email({ subject: 'x'.repeat(500), message: 'y'.repeat(9000) })], { name: 'n'.repeat(200) }));
    expect(out.name.length).toBe(80);
    expect(out.steps[0].subject!.length).toBe(200);
    expect(out.steps[0].message!.length).toBe(5000);
  });

  it('waitMs converts hours and days', () => {
    expect(waitMs({ amount: 2, unit: 'hours' })).toBe(7_200_000);
    expect(waitMs({ amount: 1, unit: 'days' })).toBe(86_400_000);
  });
});

describe('flow exitOnOrder / abandoned_cart', () => {
  const steps = [{ type: 'email', subject: 's', message: 'm' }];
  it('defaults: on for an abandoned-cart flow, off for the others, explicit value wins', () => {
    expect(normalizeFlowInput({ name: 'a', trigger: 'abandoned_cart', steps }).exitOnOrder).toBe(true);
    expect(normalizeFlowInput({ name: 'a', trigger: 'subscribed', steps }).exitOnOrder).toBe(false);
    expect(normalizeFlowInput({ name: 'a', trigger: 'abandoned_cart', steps, exitOnOrder: false }).exitOnOrder).toBe(false);
    expect(normalizeFlowInput({ name: 'a', trigger: 'order_placed', steps, exitOnOrder: true }).exitOnOrder).toBe(true);
  });
});
