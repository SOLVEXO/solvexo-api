/**
 * Real-MongoDB check of BookingPaymentsService (advance / balance by transfer):
 * receipt submit -> approve / reject, replay-safe totals, hold expiry (never touches a booking whose receipt waits),
 * balance reminders (once each), seller nudges.
 * Starts its own throw-away mongod (mongodb-memory-server). Run from solvexo-api:
 *   MONGOMS_DOWNLOAD_DIR=<dir with the mongod download> MONGOMS_VERSION=8.2.6 \
 *   NODE_OPTIONS=--max-old-space-size=4096 node node_modules/ts-node/dist/bin.js -r tsconfig-paths/register scripts/e2e-booking-payments.ts
 */
import 'reflect-metadata';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { Booking, BookingSchema } from '../src/bookings/schemas/booking.schema';
import { BookableService, BookableServiceSchema } from '../src/bookings/schemas/bookable-service.schema';
import { BookingPaymentsService } from '../src/bookings/booking-payments.service';
import { buildPaymentRequest } from '../src/bookings/utils/payment-request.util';

let failed = 0;
const ok = (c: unknown, m: string) => { if (!c) { failed++; console.log('FAIL', m); } else console.log('ok  ', m); };
const rejects = async (p: Promise<unknown>, m: string) => { try { await p; ok(false, m); } catch { ok(true, m); } };
const HOUR = 3_600_000;
const tick = () => new Promise((r) => setTimeout(r, 80));

async function main() {
  const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const conn = await mongoose.createConnection(rs.getUri(), { dbName: 'bk_pay_e2e' }).asPromise();
  const bookingModel: any = conn.model(Booking.name, BookingSchema);
  const serviceModel: any = conn.model(BookableService.name, BookableServiceSchema);

  const calls = { released: [] as string[], sales: [] as number[], mails: [] as string[], alerts: [] as string[] };
  const bookings: any = {
    instantOf: async (b: any) => new Date(Date.now() + 10 * 24 * HOUR),
    releaseBookingSlot: async (b: any) => { calls.released.push(String(b._id)); },
    recordDirectBookingSale: async (_b: any, amount: number) => { calls.sales.push(amount); },
  };
  const mailer: any = { send: async (ev: string) => { calls.mails.push(ev); } };
  const notifications: any = { notify: async (n: any) => { calls.alerts.push(n.type); } };
  const upload: any = { uploadPrivateFile: async () => ({ publicId: 'private/booking-proofs/x/1', mimeType: 'image/png', fileSize: 10 }), generateSignedUrl: () => 'https://signed.invalid/x' };
  const db: any = { repositories: { bookingModel, bookableServiceModel: serviceModel } };
  const svc = new BookingPaymentsService(db, bookings, upload, mailer, notifications);
  const png = { originalname: 'r.png', mimetype: 'image/png', size: 100, buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]) };

  const storeId = String(new Types.ObjectId());
  const serviceId = new Types.ObjectId();
  await serviceModel.collection.insertOne({ _id: serviceId, storeId, name: 'Massage', balanceDueDaysBefore: 3, isDelete: false });
  const buyerId = String(new Types.ObjectId());

  async function seed(over: any = {}, kind: 'advance' | 'balance' = 'advance', pStatus = 'awaiting') {
    const _id = new Types.ObjectId();
    const pid = new Types.ObjectId();
    const req: any = { ...buildPaymentRequest({ kind, amount: 25, dueAt: new Date(Date.now() + 5 * HOUR), instructions: [{ label: 'Bank', details: 'x' }] }), _id: pid, status: pStatus };
    await bookingModel.collection.insertOne({
      _id, storeId, sellerId: 's1', serviceId, buyerId, customerName: 'Ali', date: new Date(Date.now() + 10 * 24 * HOUR), startTime: '10:00', endTime: '11:00',
      status: kind === 'advance' ? 'pending_payment' : 'confirmed', price: 100, amountPaid: kind === 'advance' ? 0 : 25, balanceDue: kind === 'advance' ? 100 : 75,
      holdExpiresAt: kind === 'advance' ? new Date(Date.now() + 5 * HOUR) : null, payments: [req], ...over,
    });
    return { id: String(_id), pid: String(pid) };
  }
  const get = (id: string) => bookingModel.collection.findOne({ _id: new Types.ObjectId(id) });

  // 1. receipt -> approve confirms, totals move once, replay is refused
  {
    const { id, pid } = await seed();
    await svc.submitProofForBuyer(buyerId, id, pid, png, { reference: 'TX1' }, storeId);
    let b: any = await get(id);
    ok(b.payments[0].status === 'submitted' && b.payments[0].submissionCount === 1, 'receipt moves the request to submitted');
    await tick();
    ok(calls.alerts.includes('booking_payment_submitted'), 'seller is alerted when a receipt arrives');
    await rejects(svc.submitProofForBuyer(buyerId, id, pid, png, { reference: 'TX2' }, storeId), 'a second receipt while one is waiting is refused');
    await rejects(svc.submitProofForBuyer(String(new Types.ObjectId()), id, pid, png, { reference: 'x' }, storeId), 'another customer cannot send a receipt');
    const [a1, a2] = await Promise.allSettled([svc.approve(storeId, id, pid, 'seller1'), svc.approve(storeId, id, pid, 'seller2')]);
    ok([a1, a2].filter((r) => r.status === 'fulfilled').length === 1, 'two parallel approves: exactly one wins');
    b = await get(id);
    ok(b.status === 'confirmed' && b.amountPaid === 25 && b.balanceDue === 75 && b.holdExpiresAt === null, 'advance approved: confirmed, paid 25, balance 75, hold cleared');
    ok(calls.sales.length === 1 && calls.sales[0] === 25, 'finance row recorded once');
    ok(b.payments.some((p: any) => p.kind === 'balance' && p.status === 'awaiting' && p.amount === 75) && !!b.balanceDueAt, 'balance request scheduled 3 days before the start');
    await rejects(svc.approve(storeId, id, pid, 's'), 'approving again is refused');
  }

  // 2. reject: needs a reason, only a submitted receipt, customer can resend
  {
    const { id, pid } = await seed();
    await rejects(svc.reject(storeId, id, pid, 'no', 's'), 'cannot reject a request with no receipt');
    await svc.submitProofForBuyer(buyerId, id, pid, null, { reference: 'TXR' }, storeId);
    await rejects(svc.reject(storeId, id, pid, 'x', 's'), 'a reason is required');
    await svc.reject(storeId, id, pid, 'Amount does not match', 's');
    await tick();
    ok(calls.mails.includes('booking_advance_rejected'), 'customer is mailed when the receipt is rejected');
    await svc.submitProofForBuyer(buyerId, id, pid, null, { reference: 'TXR2' }, storeId);
    const b: any = await get(id);
    ok(b.payments[0].status === 'submitted' && b.payments[0].submissionCount === 2, 'after a rejection the customer can send another receipt');
  }

  // 3. hold expiry
  {
    const dead = await seed({ holdExpiresAt: new Date(Date.now() - HOUR) });
    const waiting = await seed({ holdExpiresAt: new Date(Date.now() - HOUR) });
    await svc.submitProofForBuyer(buyerId, waiting.id, waiting.pid, null, { reference: 'T' }, storeId).catch(() => undefined);
    // the late receipt is refused by the hold check, so force the "receipt is waiting" state directly
    await bookingModel.collection.updateOne({ _id: new Types.ObjectId(waiting.id), 'payments._id': new Types.ObjectId(waiting.pid) }, { $set: { 'payments.$.status': 'submitted' } });
    const live = await seed();
    const r = await svc.expireHolds();
    const d: any = await get(dead.id); const w: any = await get(waiting.id); const l: any = await get(live.id);
    ok(r.expired === 1 && d.status === 'cancelled_by_seller' && calls.released.includes(dead.id), 'an unpaid expired hold is cancelled and the seats released');
    ok(w.status === 'pending_payment', 'a booking whose receipt waits for the seller is never expired');
    ok(l.status === 'pending_payment', 'a hold still running is left alone');
    ok(calls.mails.includes('booking_advance_expired'), 'customer is told the time was released');
    await rejects(svc.submitProofForBuyer(buyerId, dead.id, dead.pid, null, { reference: 'late' }, storeId), 'a receipt after expiry is refused');
  }

  // 4. balance reminders: first inside 3 days, final inside 24h, each once
  {
    const inTwo = await seed({}, 'balance');
    await bookingModel.collection.updateOne({ _id: new Types.ObjectId(inTwo.id) }, { $set: { 'payments.0.dueAt': new Date(Date.now() + 48 * HOUR) } });
    calls.mails.length = 0;
    const a = await svc.sendBalanceReminders();
    const b2 = await svc.sendBalanceReminders();
    ok(a.sent === 1 && b2.sent === 0, 'first balance reminder sent once');
    await bookingModel.collection.updateOne({ _id: new Types.ObjectId(inTwo.id) }, { $set: { 'payments.0.dueAt': new Date(Date.now() + 5 * HOUR) } });
    const c = await svc.sendBalanceReminders();
    const d2 = await svc.sendBalanceReminders();
    ok(c.sent === 1 && d2.sent === 0, 'final reminder sent once');
    ok(calls.mails.every((m) => m === 'booking_balance_reminder'), 'reminders use the balance e-mail');
  }

  // 5. seller nudge only after 12h, then not again within 12h
  {
    const old = await seed();
    await svc.submitProofForBuyer(buyerId, old.id, old.pid, null, { reference: 'N' }, storeId);
    const fresh = await svc.nudgeSellersAboutReceipts();
    const o1: any = await get(old.id);
    ok(fresh.nudged >= 0 && !o1.payments[0].sellerRemindedAt, 'no nudge for a receipt that is only minutes old');
    const later = new Date(Date.now() + 13 * HOUR);
    const n1 = await svc.nudgeSellersAboutReceipts(later);
    const n2 = await svc.nudgeSellersAboutReceipts(later);
    ok(n1.nudged >= 1 && n2.nudged === 0, 'nudge after 12h, once');
  }

  await conn.close(); await rs.stop();
  console.log(failed ? `\n${failed} FAILED` : '\nALL OK');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
