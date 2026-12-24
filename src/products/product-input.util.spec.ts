/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import {
  assertMoney, assertStockQuantity, copySku, findDuplicateSku, generateSkus, normalizeBarcode, normalizeSku,
  normalizeStatus, resolveScheduledAt, normalizeSizeChart,
} from './product-input.util';

describe('normalizeSizeChart', () => {
  const ok = { title: 'Tops', unit: 'cm', columns: ['Chest', 'Waist'], rows: [{ label: 'S', values: ['90', '70'] }, { label: 'M', values: ['96', '76'] }], note: 'Body measurements' };

  it('keeps a valid chart', () => {
    expect(normalizeSizeChart(ok)).toEqual(ok);
  });
  it('returns null for nothing, so the chart can be cleared', () => {
    expect(normalizeSizeChart(undefined)).toBeNull();
    expect(normalizeSizeChart(null)).toBeNull();
    expect(normalizeSizeChart({ title: 'x', columns: [], rows: [] })).toBeNull();
  });
  it('drops empty rows and pads short rows to the column count', () => {
    const r = normalizeSizeChart({ columns: ['A', 'B', 'C'], rows: [{ label: 'S', values: ['1'] }, { label: '', values: [] }] });
    expect(r?.rows).toEqual([{ label: 'S', values: ['1', '', ''] }]);
    expect(r?.title).toBe('Size chart');
  });
  it('rejects bad shapes and too many columns/rows', () => {
    expect(() => normalizeSizeChart('x')).toThrow(BadRequestException);
    expect(() => normalizeSizeChart({ columns: 'a', rows: [] })).toThrow(BadRequestException);
    expect(() => normalizeSizeChart({ columns: Array(9).fill('c'), rows: [{ label: 'S', values: [] }] })).toThrow(BadRequestException);
    expect(() => normalizeSizeChart({ columns: ['A'], rows: Array(31).fill({ label: 'S', values: ['1'] }) })).toThrow(BadRequestException);
  });
  it('rejects over-long text and ignores unknown units', () => {
    expect(() => normalizeSizeChart({ title: 'x'.repeat(61), columns: ['A'], rows: [{ label: 'S', values: ['1'] }] })).toThrow(BadRequestException);
    expect(normalizeSizeChart({ columns: ['A'], rows: [{ label: 'S', values: ['1'] }], unit: 'miles' })?.unit).toBe(undefined);
  });
});

describe('product-input.util', () => {
  describe('assertMoney', () => {
    it('rounds to cents', () => expect(assertMoney(10.005 + 0.1, 'Price')).toBe(10.11));
    it.each([-1, NaN, Infinity, '5', null, undefined])('rejects %p', (v) => {
      expect(() => assertMoney(v, 'Price')).toThrow(BadRequestException);
    });
    it('accepts zero', () => expect(assertMoney(0, 'Price')).toBe(0));
  });

  describe('assertStockQuantity', () => {
    it('accepts whole numbers', () => expect(assertStockQuantity(7)).toBe(7));
    it.each([-1, 1.5, NaN, '3', null])('rejects %p', (v) => {
      expect(() => assertStockQuantity(v)).toThrow(BadRequestException);
    });
  });

  describe('SKU / barcode', () => {
    it('trims and nulls blanks', () => {
      expect(normalizeSku('  AB-1 ')).toBe('AB-1');
      expect(normalizeSku('   ')).toBeNull();
      expect(normalizeSku(undefined)).toBeNull();
    });
    it('rejects spaces, non-text and over-long SKUs', () => {
      expect(() => normalizeSku('A B')).toThrow(BadRequestException);
      expect(() => normalizeSku(12 as any)).toThrow(BadRequestException);
      expect(() => normalizeSku('x'.repeat(500))).toThrow(BadRequestException);
    });
    it('accepts numeric barcodes', () => expect(normalizeBarcode(123456)).toBe('123456'));
    it('rejects object barcodes', () => expect(() => normalizeBarcode({} as any)).toThrow(BadRequestException));
  });

  describe('generateSkus', () => {
    it('is deterministic and skips taken values', () => {
      const out = generateSkus('abcdef123456', 3, ['SKU-123456-1', 'SKU-123456-3']);
      expect(out).toEqual(['SKU-123456-2', 'SKU-123456-4', 'SKU-123456-5']);
      expect(new Set(out).size).toBe(3);
    });
  });

  it('findDuplicateSku finds the first repeat and ignores blanks', () => {
    expect(findDuplicateSku(['A', 'B', null, '', 'A'])).toBe('A');
    expect(findDuplicateSku(['A', 'B', null, ''])).toBeNull();
  });

  describe('copySku', () => {
    it('suffixes -COPY then numbers further copies', () => {
      const taken = new Set<string>();
      expect(copySku('ABC', taken)).toBe('ABC-COPY');
      expect(copySku('ABC', taken)).toBe('ABC-COPY-2');
      expect(copySku('ABC', taken)).toBe('ABC-COPY-3');
    });
  });

  describe('status / scheduling', () => {
    it('defaults to draft, rejects unknown', () => {
      expect(normalizeStatus(undefined)).toBe('draft');
      expect(() => normalizeStatus('bogus')).toThrow(BadRequestException);
    });
    it('only scheduled products carry a date', () => {
      expect(resolveScheduledAt('active', '2030-01-01')).toBeNull();
    });
    it('requires a valid future date for scheduled', () => {
      const now = new Date('2026-10-13T00:00:00Z');
      expect(() => resolveScheduledAt('scheduled', undefined, now)).toThrow(BadRequestException);
      expect(() => resolveScheduledAt('scheduled', 'nope', now)).toThrow(BadRequestException);
      expect(() => resolveScheduledAt('scheduled', '2026-10-01', now)).toThrow(BadRequestException);
      expect(resolveScheduledAt('scheduled', '2026-10-14T00:00:00Z', now)?.toISOString()).toBe('2026-10-14T00:00:00.000Z');
    });
  });
});

import { normalizeOptionSwatches } from './product-input.util';

describe('normalizeOptionSwatches', () => {
  it('keeps seller colours, expands #rgb, lower-cases, drops blank colours and duplicates', () => {
    expect(normalizeOptionSwatches([
      { option: 'Color', value: 'Royal Green', color: '#1B5E20' },
      { option: 'Color', value: 'Red', color: '#F00' },
      { option: 'Color', value: 'Blue', color: '' },
      { option: 'color', value: 'red', color: '#00ff00' },
    ])).toEqual([
      { option: 'Color', value: 'Royal Green', color: '#1b5e20' },
      { option: 'Color', value: 'Red', color: '#ff0000' },
    ]);
  });
  it('nothing sent = nothing saved; a non-hex colour is rejected', () => {
    expect(normalizeOptionSwatches(undefined)).toEqual([]);
    expect(() => normalizeOptionSwatches([{ option: 'Color', value: 'Red', color: 'red' }])).toThrow(BadRequestException);
    expect(() => normalizeOptionSwatches('x')).toThrow(BadRequestException);
  });
});

describe('normalizeMoreVideos', () => {
  const { normalizeMoreVideos } = require('./product-input.util');
  const cloud = 'https://res.cloudinary.com/demo/video/upload/v1/a.mp4';
  it('no value means none', () => {
    expect(normalizeMoreVideos(undefined)).toEqual([]);
    expect(normalizeMoreVideos(null)).toEqual([]);
    expect(normalizeMoreVideos([])).toEqual([]);
  });
  it('keeps valid https links in order and drops empties and duplicates', () => {
    expect(normalizeMoreVideos([cloud, '', 'https://youtu.be/abc123xyz', cloud])).toEqual([cloud, 'https://youtu.be/abc123xyz']);
  });
  it('refuses a non-list, a non-https link, a private host and an image upload', () => {
    expect(() => normalizeMoreVideos('x')).toThrow(BadRequestException);
    expect(() => normalizeMoreVideos(['http://x.com/a.mp4'])).toThrow(BadRequestException);
    expect(() => normalizeMoreVideos(['https://localhost/a.mp4'])).toThrow(BadRequestException);
    expect(() => normalizeMoreVideos(['https://res.cloudinary.com/demo/image/upload/a.jpg'])).toThrow(BadRequestException);
  });
  it('allows up to 5 extra videos and refuses a 6th', () => {
    const five = Array.from({ length: 5 }, (_, i) => `https://cdn.example.com/v${i}.mp4`);
    expect(normalizeMoreVideos(five)).toHaveLength(5);
    expect(() => normalizeMoreVideos([...five, 'https://cdn.example.com/v5.mp4'])).toThrow(BadRequestException);
  });
});
