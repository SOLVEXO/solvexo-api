import { cleanValues, sanitizeFieldDefs, sanitizeLabels, snapshotValues } from './checkout-custom-fields.util';

const defs = sanitizeFieldDefs([
  { id: 'cnic', label: 'CNIC', type: 'text', required: true },
  { id: 'slot', label: 'Time', type: 'select', options: ['Morning', 'Evening'], required: false },
  { id: 'gift', label: 'Gift', type: 'checkbox' },
]);

describe('checkout custom fields', () => {
  it('rejects bad definitions', () => {
    expect(() => sanitizeFieldDefs([{ id: 'Bad Id', label: 'x', type: 'text' }])).toThrow();
    expect(() => sanitizeFieldDefs([{ id: 'a', label: '', type: 'text' }])).toThrow();
    expect(() => sanitizeFieldDefs([{ id: 'a', label: 'x', type: 'select', options: ['one'] }])).toThrow();
    expect(() => sanitizeFieldDefs(new Array(6).fill(0).map((_, i) => ({ id: 'f' + i, label: 'x', type: 'text' })))).toThrow();
    expect(() => sanitizeFieldDefs([{ id: 'a', label: 'x', type: 'text' }, { id: 'a', label: 'y', type: 'text' }])).toThrow();
  });
  it('only keeps declared answers and checks choices', () => {
    expect(cleanValues(defs, { cnic: ' 123 ', evil: 'x', slot: 'Morning', gift: 'true' }, false)).toEqual({ cnic: '123', slot: 'Morning', gift: 'true' });
    expect(() => cleanValues(defs, { slot: 'Midnight' }, false)).toThrow();
  });
  it('requires required answers only when asked to', () => {
    expect(cleanValues(defs, {}, false)).toEqual({});
    expect(() => cleanValues(defs, {}, true)).toThrow();
    expect(cleanValues(defs, { cnic: '1' }, true)).toEqual({ cnic: '1' });
  });
  it('freezes labels on the order', () => {
    expect(snapshotValues(defs, { cnic: '1', gift: 'true' })).toEqual([{ id: 'cnic', label: 'CNIC', value: '1' }, { id: 'gift', label: 'Gift', value: 'Yes' }]);
  });
  it('limits label wording', () => {
    expect(sanitizeLabels({ state: ' Area ', city: '' })).toEqual({ state: 'Area' });
    expect(() => sanitizeLabels({ nope: 'x' })).toThrow();
    expect(() => sanitizeLabels({ state: 'x'.repeat(41) })).toThrow();
  });
});
