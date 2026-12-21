import { FakeModel, makeDb, paidOrder, digitalProduct } from '../digital-access/testing/fake-db.kit-spec';
import { TicketsService } from './tickets.service';
import { buildTicketsPdf } from './ticket-pdf.util';
import { DigitalMailerService } from '../digital-access/digital-mailer.service';

const HOUR = 60 * 60 * 1000;

function setup() {
  const kit = makeDb();
  const ticketModel = new FakeModel();
  (ticketModel as any).unique = ['orderItemId', 'seq'];
  kit.storeModel.rows.push({ _id: 's1', name: 'Main Hall Events', timezone: 'Asia/Karachi', country: 'PK' });
  kit.userModel.rows.push({ _id: 'c1', name: 'Sara Khan', email: 'sara@example.com' });
  kit.productModel.rows.push(digitalProduct({ digital: { ticket: { enabled: true, startsAt: new Date('2026-12-20T13:00:00Z'), venue: 'Main Hall, Karachi' } } }));
  kit.orderModel.rows.push(paidOrder({ sellerOrders: [{ storeId: 's1', items: [{ _id: 'i1', type: 'digital', productId: 'p1', quantity: 2, status: 'pending' }] }] }));
  const svc = new TicketsService(kit.db, ticketModel as any, new FakeModel() as any);
  return { kit, ticketModel, svc };
}

describe('ticket e-mail claim', () => {
  it('claims the new tickets of an order once and builds one PDF per product', async () => {
    const s = setup();
    expect(await s.svc.issueForOrder('o1')).toBe(2);
    const first = await s.svc.claimForMail('o1');
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ storeId: 's1', customerId: 'c1', productName: 'Brand Kit', count: 2, venue: 'Main Hall, Karachi' });
    expect(first[0].when).toContain('2026');
    expect(first[0].pdf.subarray(0, 5).toString()).toBe('%PDF-');
    // a second event for the same order sends nothing more
    expect(await s.svc.claimForMail('o1')).toEqual([]);
  });

  it('gives a batch back when the send failed, so the next event retries', async () => {
    const s = setup();
    await s.svc.issueForOrder('o1');
    const [batch] = await s.svc.claimForMail('o1');
    await s.svc.releaseMailClaim(batch.ticketIds);
    expect(await s.svc.claimForMail('o1')).toHaveLength(1);
  });

  it('does not mail old tickets (a buyer opening an old order gets no surprise mail)', async () => {
    const s = setup();
    await s.svc.issueForOrder('o1');
    s.ticketModel.rows.forEach((r) => { r.createdAt = new Date(Date.now() - 30 * HOUR); });
    expect(await s.svc.claimForMail('o1')).toEqual([]);
  });
});

describe('buyer ticket PDF', () => {
  it('prints the buyer\'s valid tickets and nothing for a refunded order', async () => {
    const s = setup();
    await s.svc.issueForOrder('o1');
    const pdf = await s.svc.pdfForBuyer('s1', 'c1');
    expect(pdf?.subarray(0, 5).toString()).toBe('%PDF-');
    s.kit.orderModel.rows[0].sellerOrders[0].items[0].status = 'refunded';
    expect(await s.svc.pdfForBuyer('s1', 'c1')).toBeNull();
  });

  it('never prints someone else\'s ticket', async () => {
    const s = setup();
    await s.svc.issueForOrder('o1');
    expect(await s.svc.pdfForBuyer('s1', 'someone-else')).toBeNull();
  });
});

describe('buildTicketsPdf', () => {
  const entry = (over: any = {}) => ({ code: 'TK-AB23-CD45-EF67', seq: 1, total: 1, storeName: 'Shop', eventName: 'Gala', holder: 'Ali', when: 'Sat, 20 Dec 2026', venue: 'Hall', ...over });

  it('makes one page per ticket', async () => {
    const buf = await buildTicketsPdf([entry(), entry({ seq: 2, total: 2 }), entry({ seq: 3, total: 3 })]);
    const { PDFDocument } = await import('pdf-lib');
    expect((await PDFDocument.load(buf)).getPageCount()).toBe(3);
  });

  it('survives names the standard font cannot draw (Urdu, emoji, very long text)', async () => {
    const buf = await buildTicketsPdf([entry({ holder: 'علی احمد', eventName: 'Gala '.repeat(60), storeName: '🎉 Store' })]);
    expect(buf.length).toBeGreaterThan(500);
  });
});

describe('DigitalMailerService.ticketsIssued', () => {
  const batch = { productName: 'Gala', count: 2, when: 'Sat, 20 Dec 2026', venue: 'Main Hall', pdf: Buffer.from('%PDF-x') };

  function mailer(user: any) {
    const kit = makeDb();
    kit.storeModel.rows.push({ _id: 's1', name: 'Shop', slug: 'shop' });
    kit.userModel.rows.push(user);
    const sent: any[] = [];
    const notifications: any = { sendCustomerEmail: async (a: any) => { sent.push(a); return 'sent'; } };
    return { svc: new DigitalMailerService(kit.db, notifications), sent };
  }

  it('attaches the PDF and fills the ticket variables', async () => {
    const m = mailer({ _id: 'c1', name: 'Sara', email: 'sara@example.com' });
    expect(await m.svc.ticketsIssued('s1', 'c1', batch)).toBe('sent');
    expect(m.sent[0].event).toBe('ticket_issued');
    expect(m.sent[0].attachments[0]).toMatchObject({ filename: 'tickets.pdf', contentType: 'application/pdf' });
    expect(m.sent[0].vars).toMatchObject({ productName: 'Gala', ticketCount: '2 tickets', eventDate: 'Date: Sat, 20 Dec 2026', venue: 'Venue: Main Hall' });
  });

  it('says "1 ticket" and leaves empty date / venue lines out', async () => {
    const m = mailer({ _id: 'c1', name: 'Sara', email: 'sara@example.com' });
    await m.svc.ticketsIssued('s1', 'c1', { ...batch, count: 1, when: '', venue: null });
    expect(m.sent[0].vars).toMatchObject({ ticketCount: '1 ticket', eventDate: '', venue: '' });
  });

  it('skips a guest that has no real address', async () => {
    const m = mailer({ _id: 'c1', name: 'Guest', email: 'guest-1@guest.invalid', isGuest: true });
    expect(await m.svc.ticketsIssued('s1', 'c1', batch)).toBe('skipped');
    expect(m.sent).toHaveLength(0);
  });
});

describe('seller resend', () => {
  it('rebuilds the valid tickets of the same order + product, even for old tickets, and changes no mail state', async () => {
    const s = setup();
    await s.svc.issueForOrder('o1');
    s.ticketModel.rows.forEach((r) => { r.createdAt = new Date(Date.now() - 90 * HOUR); r.mailedAt = new Date(); });
    const batch = await s.svc.batchForResend('s1', String(s.ticketModel.rows[0]._id));
    expect(batch).toMatchObject({ storeId: 's1', customerId: 'c1', count: 2, productName: 'Brand Kit' });
    expect(batch!.pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(s.ticketModel.rows.every((r) => r.mailedAt)).toBe(true);
  });

  it('gives nothing for a refunded order, another store, or an unknown ticket', async () => {
    const s = setup();
    await s.svc.issueForOrder('o1');
    const id = String(s.ticketModel.rows[0]._id);
    expect(await s.svc.batchForResend('other-store', id)).toBeNull();
    expect(await s.svc.batchForResend('s1', 'nope')).toBeNull();
    s.kit.orderModel.rows[0].sellerOrders[0].items[0].status = 'refunded';
    expect(await s.svc.batchForResend('s1', id)).toBeNull();
  });
});
