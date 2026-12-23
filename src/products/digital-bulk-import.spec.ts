/* eslint-disable prettier/prettier */
import { assertPublicHttpsUrl } from './remote-file-ingest.util';
import { importDigitalProductsCsvRows } from './digital-bulk-import';
import { importKeyStockCsv } from './digital-keys-import';
import { importCoursesCsv } from '../courses/course-bulk-import';

const chain = (rows: any) => ({ select: () => ({ lean: async () => rows }), lean: async () => rows });
const storeModel = { findOne: () => ({ lean: async () => ({ _id: 's1', sellerId: 'u1', status: 'active' }), select: () => ({ lean: async () => ({ _id: 's1', sellerId: 'u1' }) }) }) };

describe('remote file links', () => {
  it('refuses http, credentials and private addresses', async () => {
    await expect(assertPublicHttpsUrl('http://example.com/a.pdf')).rejects.toThrow();
    await expect(assertPublicHttpsUrl('https://user:pw@example.com/a.pdf')).rejects.toThrow();
    await expect(assertPublicHttpsUrl('https://127.0.0.1/a.pdf')).rejects.toThrow();
    await expect(assertPublicHttpsUrl('https://169.254.169.254/latest/meta-data')).rejects.toThrow();
    await expect(assertPublicHttpsUrl('https://10.0.0.5/a.pdf')).rejects.toThrow();
    await expect(assertPublicHttpsUrl('not a url')).rejects.toThrow();
  });
});

describe('digital products import', () => {
  const edits: any[] = [];
  const make = (existing: any[] = [], created: any[] = []) => ({
    repos: {
      storeModel: { findOne: () => ({ lean: async () => ({ _id: 's1', sellerId: 'u1', status: 'active' }), select: () => ({ lean: async () => ({ _id: 's1', sellerId: 'u1' }) }) }) },
      categoryModel: { find: () => chain([{ _id: 'c1', name: 'Design' }]) },
      productModel: { findOne: () => chain(existing.length ? existing[0] : null) },
      productVariantModel: { findOne: () => ({ sort: () => chain({ _id: 'v1', price: 5 }) }) },
    },
    editProduct: async (_s: string, b: any) => { edits.push(['product', b]); },
    updateVariant: async (_s: string, _p: string, _v: string, d: any) => { edits.push(['variant', d]); },
    addDigitalProduct: async (_s: string, body: any) => { created.push(body); return { success: true }; },
    upload: { uploadPrivateFile: async () => { throw new Error('must not upload in a preview'); } },
    assertFeature: async () => undefined,
  });

  it('creates a link-only product with pay-what-you-want and license settings', async () => {
    const created: any[] = [];
    const csv = 'Title,Price,Access Links,Pay What You Want,Minimum Price,License Keys,Devices Per Key\nBrush Pack,19,Group|https://chat.example.com/x,yes,5,yes,3\n';
    const res: any = await importDigitalProductsCsvRows(make([], created) as any, 'u1', 's1', csv);
    expect(res.data.created).toBe(1);
    expect(created[0].payWhatYouWant).toEqual({ enabled: true, minPrice: 5 });
    expect(created[0].digital.accessLinks).toEqual([{ label: 'Group', url: 'https://chat.example.com/x' }]);
    expect(created[0].digital.licenseKeys).toEqual({ enabled: true, activationLimit: 3 });
  });

  it('fails only the row that has nothing to deliver, and a pay-what-you-want row without a minimum', async () => {
    const csv = 'Title,Price,Pay What You Want\nEmpty,5,no\nPwyw,5,yes\n';
    const res: any = await importDigitalProductsCsvRows(make() as any, 'u1', 's1', csv);
    expect(res.data.failedCount).toBe(2);
    expect(res.data.failed.map((f: any) => f.error).join(' ')).toContain('File URL or Access Link');
    expect(res.data.failed.map((f: any) => f.error).join(' ')).toContain('Minimum Price');
  });

  it('a preview never downloads or creates anything, and blocks an unsafe link', async () => {
    const created: any[] = [];
    const csv = 'Title,Price,File URL\nA,5,https://127.0.0.1/a.pdf\n';
    const res: any = await importDigitalProductsCsvRows(make([], created) as any, 'u1', 's1', csv, { dryRun: true });
    expect(res.data.failedCount).toBe(1);
    expect(created.length).toBe(0);
  });

  it('an existing product is updated from the non-blank cells and shows before/after', async () => {
    edits.length = 0;
    const res: any = await importDigitalProductsCsvRows(make([{ _id: 'p1', description: 'old' }]) as any, 'u1', 's1', 'Title,Price,Description\nA,9,new text\n');
    expect(res.data.updated).toBe(1);
    expect(res.data.changedRows[0].changes.join(' | ')).toContain('price: 5 → 9');
    expect(edits.some((e) => e[0] === 'product' && e[1].description === 'new text')).toBe(true);
    // a digital product's price goes through the product edit (the variant route refuses non-physical products)
    expect(edits.some((e) => e[0] === 'product' && e[1].price === 9 && e[1].description === 'new text')).toBe(true);
    expect(edits.some((e) => e[0] === 'variant')).toBe(false);
  });

  it('a preview of an update changes nothing', async () => {
    edits.length = 0;
    const res: any = await importDigitalProductsCsvRows(make([{ _id: 'p1' }]) as any, 'u1', 's1', 'Title,Price\nA,9\n', { dryRun: true });
    expect(res.data.updated).toBe(1);
    expect(edits.length).toBe(0);
  });

  it('skips a product that already exists', async () => {
    const res: any = await importDigitalProductsCsvRows(make([{ _id: 'p1' }]) as any, 'u1', 's1', 'Title,Price,Access Links\nA,5,https://x.example.com/a\n');
    expect(res.data.skipped).toBe(1);
    expect(res.data.created).toBe(0);
  });
});

describe('digital import: copies, tickets, delivery message, bundles', () => {
  const build = (store: any, members: Record<string, any>) => {
    const created: any[] = [];
    const deps: any = {
      repos: {
        storeModel: { findOne: () => ({ lean: async () => store, select: () => ({ lean: async () => store }), ...store }) },
        categoryModel: { find: () => chain([]) },
        productModel: {
          findOne: (q: any) => {
            if (q.type === 'digital') {
              const source = q.name.source.slice(1, -1).replace(/\\/g, '');
              const hit = members[source.toLowerCase()];
              return chain(hit ?? null);
            }
            return chain(null); // no product with this name yet
          },
        },
      },
      addDigitalProduct: async (_s: string, body: any) => { created.push(body); return { success: true }; },
      upload: { uploadPrivateFile: async () => { throw new Error('no upload'); } },
      assertFeature: async () => undefined,
    };
    return { deps, created };
  };
  const base = { _id: 's1', sellerId: 'u1', status: 'active', timezone: 'Asia/Karachi' };
  const head = 'Title,Price,Access Links,Copies Limit,Event Ticket,Event Date,Venue,Delivery Message,Bundle Products\n';
  const link = 'Group|https://chat.example.com/x';

  it('stores copies, delivery message and a ticket with the date read in the STORE time zone', async () => {
    const { deps, created } = build(base, {});
    const res: any = await importDigitalProductsCsvRows(deps, 'u1', 's1', `${head}Gala,50,${link},200,yes,2027-03-15 19:00,City Hall,Read me first,\n`);
    expect(res.data.created).toBe(1);
    const d = created[0].digital;
    expect(d.copiesLimit).toBe(200);
    expect(d.buyerDeliveryMessage).toBe('Read me first');
    expect(d.ticket.enabled).toBe(true);
    expect(d.ticket.venue).toBe('City Hall');
    // 19:00 in Karachi (UTC+5) is 14:00 UTC
    expect(d.ticket.startsAt.toISOString()).toBe('2027-03-15T14:00:00.000Z');
  });

  it('a product without these cells gets none of the new fields', async () => {
    const { deps, created } = build(base, {});
    await importDigitalProductsCsvRows(deps, 'u1', 's1', `${head}Plain,5,${link},,,,,,\n`);
    const d = created[0].digital;
    expect(d.copiesLimit).toBe(undefined);
    expect(d.ticket).toBe(undefined);
    expect(d.bundleProductIds).toBe(undefined);
    expect(d.buyerDeliveryMessage).toBe(undefined);
  });

  it('refuses a bad copies number, a bad or impossible date, and a too-long venue', async () => {
    const { deps, created } = build(base, {});
    const csv = `${head}A,5,${link},0,no,,,,\nB,5,${link},,yes,15/03/2027,,,\nC,5,${link},,yes,2027-02-31,,,\nD,5,${link},,yes,2027-03-15 25:00,,,\nE,5,${link},,yes,2027-03-15,${'x'.repeat(201)},,\n`;
    const res: any = await importDigitalProductsCsvRows(deps, 'u1', 's1', csv);
    expect(created.length).toBe(0);
    expect(res.data.failedCount).toBe(5);
    const errs = res.data.failed.map((f: any) => f.error).join(' | ');
    expect(errs).toContain('Copies Limit');
    expect(errs).toContain('2027-03-15 19:00');
    expect(errs).toContain('not a real date');
    expect(errs).toContain('Venue');
  });

  it('an event date is ignored when the product is not a ticket', async () => {
    const { deps, created } = build(base, {});
    const res: any = await importDigitalProductsCsvRows(deps, 'u1', 's1', `${head}Nope,5,${link},,no,not-a-date,,,\n`);
    expect(res.data.created).toBe(1);
    expect(created[0].digital.ticket).toBe(undefined);
  });

  it('finds bundle members by name (case-insensitive), refuses unknown ones and members that are already bundles', async () => {
    const { deps, created } = build(base, {
      'brush pack': { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', digital: {} },
      'texture pack': { _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', digital: { bundleProductIds: ['x'] } },
    });
    const csv = `${head}All,30,${link},,,,,,Brush Pack\nBad1,30,${link},,,,,,Nothing Here\nBad2,30,${link},,,,,,Texture Pack\n`;
    const res: any = await importDigitalProductsCsvRows(deps, 'u1', 's1', csv);
    expect(res.data.created).toBe(1);
    expect(created[0].digital.bundleProductIds).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaa']);
    const errs = res.data.failed.map((f: any) => f.error).join(' | ');
    expect(errs).toContain('"Nothing Here" not found');
    expect(errs).toContain('already a bundle');
  });
});

describe('key stock import', () => {
  const deps = (added: any[]) => ({
    repos: {
      storeModel,
      productModel: { find: () => chain([{ _id: 'p1', name: 'Game Key', slug: 'game-key' }]) },
    },
    addStock: async (_s: string, p: string, keys: string[]) => { added.push({ p, keys }); return { added: keys.length, duplicates: 0, invalid: 0, servedWaitingOrders: 0 }; },
    assertFeature: async () => undefined,
  });

  it('groups keys per product, reports unknown products and never returns a key', async () => {
    const added: any[] = [];
    const csv = 'Product,Key\nGame Key,AAAA-BBBB-CCCC\ngame-key,DDDD-EEEE-FFFF\nNo Such,ZZZZ-YYYY-XXXX\n';
    const res: any = await importKeyStockCsv(deps(added) as any, 'u1', 's1', csv);
    expect(added[0].keys.length).toBe(2);
    expect(res.data.added).toBe(2);
    expect(res.data.keysWithUnknownProduct).toBe(1);
    const text = JSON.stringify(res);
    for (const k of ['AAAA-BBBB-CCCC', 'DDDD-EEEE-FFFF', 'ZZZZ-YYYY-XXXX']) expect(text.includes(k)).toBe(false);
  });

  it('a preview saves nothing', async () => {
    const added: any[] = [];
    const res: any = await importKeyStockCsv(deps(added) as any, 'u1', 's1', 'Product,Key\nGame Key,AAAA-BBBB-CCCC\nGame Key,aaaa-bbbb-cccc\n', { dryRun: true });
    expect(added.length).toBe(0);
    expect(res.data.added).toBe(1);
    expect(res.data.duplicates).toBe(1);
  });
});

describe('course import', () => {
  const run = async (csv: string, existing: any = null, dryRun = false) => {
    const created: any[] = [];
    const res = await importCoursesCsv({
      courseModel: { findOne: () => chain(existing) },
      productModel: { findOne: () => chain({ _id: 'p9' }) },
      create: async (_s: string, b: any) => { created.push(b); return {}; },
      upload: { uploadPrivateFile: async () => { throw new Error('no upload'); } },
    } as any, 's1', csv, { dryRun });
    return { res, created };
  };

  it('builds one course with modules and lessons from several rows', async () => {
    const csv = 'Course,Module,Lesson Title,Lesson Type,Lesson Text,Unlock After Days\nPhoto,Basics,Welcome,text,Hello,\nPhoto,Basics,Light,text,More,7\nPhoto,Advanced,Edit,text,Edit it,\n';
    const { res, created } = await run(csv);
    expect(res.data.created).toBe(1);
    expect(created[0].modules.length).toBe(2);
    expect(created[0].modules[0].lessons.length).toBe(2);
    expect(created[0].modules[0].lessons[1]).toMatchObject({ dripMode: 'days', unlockAfterDays: 7 });
  });

  it('a bad lesson fails the whole course (no half course) and quizzes are refused', async () => {
    const csv = 'Course,Module,Lesson Title,Lesson Type,Lesson Text\nPhoto,Basics,Welcome,text,Hello\nPhoto,Basics,Test,quiz,\n';
    const { res, created } = await run(csv);
    expect(created.length).toBe(0);
    expect(res.data.failedCount).toBe(1);
    expect(res.data.created).toBe(0);
  });

  it('skips a course that already exists', async () => {
    const { res, created } = await run('Course,Module,Lesson Title,Lesson Type,Lesson Text\nPhoto,B,W,text,Hi\n', { _id: 'c1' });
    expect(res.data.skipped).toBe(1);
    expect(created.length).toBe(0);
  });
});
