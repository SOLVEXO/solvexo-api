/* eslint-disable prettier/prettier */
import { STARTERS } from './booking-starters.service';

describe('Class starter', () => {
  it('has group services with seats and a private one without', () => {
    const c = STARTERS.classes;
    expect(c.services.find((s) => s.name === 'Group class')?.capacity).toBe(12);
    expect(c.services.find((s) => s.name === 'Private session')?.capacity).toBe(undefined);
  });
});
