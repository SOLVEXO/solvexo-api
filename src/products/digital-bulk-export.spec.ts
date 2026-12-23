/* eslint-disable prettier/prettier */
import { buildDigitalExport, formatLocalEventDate } from './digital-bulk-export';
import { importDigitalProductsCsvRows, DIGITAL_IMPORT_COLUMNS } from './digital-bulk-import';
import { toCsv } from '../analytics/utils/csv.util';

const chain = (rows: any) => ({ select: () => ({ lean: async () => rows }), lean: async () => rows });

const product: any = {
  _id: 'P1', type: 'digital', slug: 'brush-pack', name: 'Brush Pack', description: '120 brushes', shortDescription: 'Instant', vendor: 'Studio North',
  categoryId: '000000000000000000000001', tags: ['brushes', 'design'], status: 'active', images: ['https://a/1.jpg', 'https://a/2.jpg'],
  imageAlts: [{ url: 'https://a/2.jpg', alt: 'Samples' }], seo: { metaTitle: 'Brush Pack | Studio', metaDescription: 'Great brushes' },
  payWhatYouWant: { enabled: true, minPrice: 5 },
  digital: {
    downloadLimit: '3', linkExpiryDays: 30, accessLinks: [{ label: 'Group', url: 'https://chat.example.com/x' }],
    licenseKeys: { enabled: false }, keyStock: { enabled: false }, copiesLimit: 200, buyerDeliveryMessage: 'Unzip first',
    ticket: { enabled: true, startsAt: new Date('2027-03-15T14:00:00Z'), venue: 'City Hall' }, bundleProductIds: ['P2'],
  },
};
const other: any = { _id: 'P2', type: 'digital', name: 'Free Sampler', digital: {} };

const build = () => buildDigitalExport({
  products: [product, { _id: 'X', type: 'physical', name: 'Mug' }],
  variantByProduct: new Map([['P1', { price: 19, compareAtPrice: 29 }]]),
  categoryNameById: new Map([['000000000000000000000001', 'Design']]),
  collectionsByProduct: new Map([['P1', ['Summer Sale']]]),
  productNameById: new Map([['P1', 'Brush Pack'], ['P2', 'Free Sampler']]),
  timeZone: 'Asia/Karachi',
});

describe('digital export', () => {
  it('uses exactly the import columns, digital products only', () => {
    const { headers, rows } = build();
    expect(headers).toEqual(DIGITAL_IMPORT_COLUMNS.map((c) => c.key));
    expect(rows).toHaveLength(1);
    const c = (k: string) => rows[0][headers.indexOf(k)];
    expect(c('Title')).toBe('Brush Pack');
    expect(c('Price')).toBe('19');
    expect(c('Category')).toBe('Design');
    expect(c('Status')).toBe('active');
    expect(c('Access Links')).toBe('Group|https://chat.example.com/x');
    expect(c('Download Limit')).toBe('3');
    expect(c('Pay What You Want')).toBe('yes');
    expect(c('Minimum Price')).toBe('5');
    expect(c('Event Ticket')).toBe('yes');
    expect(c('Event Date')).toBe('2027-03-15 19:00'); // 14:00Z in Karachi (UTC+5)
    expect(c('Bundle Products')).toBe('Free Sampler');
    expect(c('Image Alt Text')).toBe(' | Samples');
    expect(c('File URL')).toBe(''); // files are private
  });

  it('formats an event date in the store time zone', () => {
    expect(formatLocalEventDate(new Date('2027-03-15T14:00:00Z'), 'America/New_York')).toBe('2027-03-15 10:00');
    expect(formatLocalEventDate(null, 'UTC')).toBe('');
  });

  it('importing an untouched export changes nothing (the existing products are only matched)', async () => {
    const { headers, rows } = build();
    const edits: any[] = [];
    const deps: any = {
      repos: {
        storeModel: { findOne: () => ({ lean: async () => ({ _id: 's1', sellerId: 'u1', status: 'active' }), select: () => ({ lean: async () => ({ _id: 's1', sellerId: 'u1' }) }) }) },
        categoryModel: { find: () => chain([{ _id: 'C1', name: 'Design' }]) },
        productModel: {
          findOne: (q: any) => (q.type === 'digital' ? chain(other) : chain(product)),
          updateOne: async () => { throw new Error('SEO must not be rewritten'); },
        },
        productVariantModel: { findOne: () => ({ sort: () => chain({ _id: 'v1', price: 19, compareAtPrice: 29 }) }) },
        collectionModel: { find: () => chain([{ _id: 'COL1', title: 'Summer Sale' }]), updateMany: async () => ({}) },
      },
      editProduct: async (_s: string, b: any) => { edits.push(b); },
      updateVariant: async (_s: string, _p: string, _v: string, d: any) => { edits.push(d); },
      addDigitalProduct: async () => { throw new Error('must not create'); },
      upload: { uploadPrivateFile: async () => { throw new Error('must not upload'); } },
      assertFeature: async () => undefined,
    };
    const res: any = await importDigitalProductsCsvRows(deps, 'u1', 's1', toCsv(headers, rows));
    expect(res.data.failed.map((x: any) => x.error)).toEqual([]);
    expect(res.data.created).toBe(0);
    expect(edits).toEqual([]);
  });
});
