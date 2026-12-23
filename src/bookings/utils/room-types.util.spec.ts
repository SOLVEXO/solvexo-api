/* eslint-disable prettier/prettier */
import { roomsFor, sanitizeRoomTypes } from './room-types.util';

const types = sanitizeRoomTypes([{ name: 'Single', capacity: 1, extra: 5000 }, { name: 'Double', capacity: 2, extra: 0 }, { name: 'Triple', capacity: 3, extra: -0 }]);
const id = (n: string) => types.find((t) => t.name === n)!.id;

describe('room types', () => {
  it('cleans the list', () => {
    expect(types.length).toBe(3);
    expect(types[0].extra).toBe(5000);
    expect(() => sanitizeRoomTypes([{ name: 'A', capacity: 1 }, { name: 'a', capacity: 2 }])).toThrow('Two room types');
    expect(() => sanitizeRoomTypes([{ name: 'Big', capacity: 20 }])).toThrow('1 to 8');
    expect(() => sanitizeRoomTypes([{ name: 'Neg', capacity: 1, extra: -5 }])).toThrow('0 or more');
    expect(sanitizeRoomTypes('x')).toEqual([]);
  });
  it('a service without rooms ignores them', () => {
    expect(roomsFor([], [{ id: 'x', qty: 2 }], 2)).toEqual({ lines: [], extra: 0 });
  });
  it('adds the single supplement once per room', () => {
    const r = roomsFor(types, [{ id: id('Single'), qty: 1 }, { id: id('Double'), qty: 1 }], 3);
    expect(r.extra).toBe(5000);
    expect(r.lines.length).toBe(2);
    expect(roomsFor(types, [{ id: id('Single'), qty: 2 }], 2).extra).toBe(10000);
  });
  it('refuses rooms that do not fit the group', () => {
    expect(() => roomsFor(types, [], 2)).toThrow('choose a room');
    expect(() => roomsFor(types, [{ id: id('Single'), qty: 1 }], 3)).toThrow('hold 1');
    expect(() => roomsFor(types, [{ id: id('Double'), qty: 2 }], 1)).toThrow('more rooms');
    expect(() => roomsFor(types, [{ id: 'nope', qty: 1 }], 1)).toThrow('not available');
  });
  it('a double for one person is allowed (empty bed, no supplement logic needed)', () => {
    expect(roomsFor(types, [{ id: id('Double'), qty: 1 }], 1).extra).toBe(0);
  });
});
