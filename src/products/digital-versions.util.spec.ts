import { parseDigitalVersions } from './digital-versions.util';

const LIVE = [0, 1, 2];
const ok = (rows: any[]) => parseDigitalVersions(rows, LIVE);

describe('parseDigitalVersions', () => {
  it('one row is a plain product: no name needed, delivers every file', () => {
    const r = ok([{ price: 10, fileIndexes: [0] }]);
    expect(r.named).toBe(false);
    expect(r.versions[0].name).toBe('');
    expect(r.versions[0].fileIndexes).toEqual([]);
  });

  it('several rows need unique names and keep their files, sorted and de-duplicated', () => {
    const r = ok([{ name: 'Basic', price: 10, fileIndexes: [1, 0, 1] }, { name: 'Pro', price: 25.5, compareAtPrice: 40, fileIndexes: [0, 1, 2], id: 'v2' }]);
    expect(r.named).toBe(true);
    expect(r.versions[0].fileIndexes).toEqual([0, 1]);
    expect(r.versions[1]).toMatchObject({ name: 'Pro', price: 25.5, compareAtPrice: 40, id: 'v2' });
  });

  it('an empty file list means every file', () => {
    expect(ok([{ name: 'A', price: 1 }, { name: 'B', price: 2, fileIndexes: [] }]).versions.map((v) => v.fileIndexes)).toEqual([[], []]);
  });

  it('refuses a missing name, a repeated name (any case), a repeated id and no rows', () => {
    expect(() => ok([{ name: '', price: 1 }, { name: 'B', price: 1 }])).toThrow();
    expect(() => ok([{ name: 'Pro', price: 1 }, { name: ' pro ', price: 2 }])).toThrow();
    expect(() => ok([{ id: 'x', name: 'A', price: 1 }, { id: 'x', name: 'B', price: 1 }])).toThrow();
    expect(() => ok([])).toThrow();
    expect(() => parseDigitalVersions('nope', LIVE)).toThrow();
  });

  it('refuses a file that does not exist (or is archived), a bad price and too many versions', () => {
    expect(() => ok([{ name: 'A', price: 1, fileIndexes: [9] }, { name: 'B', price: 1 }])).toThrow();
    expect(() => parseDigitalVersions([{ name: 'A', price: 1, fileIndexes: [1] }, { name: 'B', price: 1 }], [0])).toThrow();
    expect(() => ok([{ name: 'A', price: -5 }, { name: 'B', price: 1 }])).toThrow();
    expect(() => ok(Array.from({ length: 21 }, (_, i) => ({ name: `V${i}`, price: 1 })))).toThrow();
  });
});
