/* eslint-disable prettier/prettier */
import { arrivalWindowEnd, canMoveJob, matchServiceArea, normalizeServiceAreas } from './field-service.util';

describe('service areas', () => {
  const areas = normalizeServiceAreas([{ name: 'DHA', places: 'DHA, Clifton', travelFee: 500 }, { name: 'Rest of Karachi', places: ['Karachi'], travelFee: 1500 }]);
  it('cleans the list', () => {
    expect(areas.length).toBe(2);
    expect(areas[0].places).toEqual(['DHA', 'Clifton']);
    expect(() => normalizeServiceAreas([{ name: 'A', places: ['x'] }, { name: 'a', places: ['y'] }])).toThrow('Two areas');
    expect(() => normalizeServiceAreas([{ name: 'A', places: [] }])).toThrow('at least one');
    expect(() => normalizeServiceAreas([{ name: 'A', places: ['x'], travelFee: -1 }])).toThrow('0 or more');
  });
  it('matches by city or by words in the street line, first area first', () => {
    expect(matchServiceArea(areas, { addressLine1: 'House 5, Phase 6, DHA', city: 'Karachi' })?.name).toBe('DHA');
    expect(matchServiceArea(areas, { addressLine1: 'Street 3', city: 'karachi' })?.name).toBe('Rest of Karachi');
    expect(matchServiceArea(areas, { addressLine1: 'Street 3', city: 'Lahore' })).toBe(null);
    expect(matchServiceArea([], { city: 'Karachi' })).toBe(null);
  });
});

describe('arrival window and job status', () => {
  it('window end', () => {
    expect(arrivalWindowEnd('10:00', 120)).toBe('12:00');
    expect(arrivalWindowEnd('22:30', 240)).toBe('23:59');
    expect(arrivalWindowEnd('10:00', 0)).toBe(null);
  });
  it('a job only moves forward', () => {
    expect(canMoveJob(null, 'on_the_way')).toBe(true);
    expect(canMoveJob('on_the_way', 'in_progress')).toBe(true);
    expect(canMoveJob('arrived', 'on_the_way')).toBe(false);
    expect(canMoveJob('done', 'done')).toBe(false);
    expect(canMoveJob(null, 'scheduled')).toBe(false);
  });
});
