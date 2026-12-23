/**
 * Real-MongoDB check of rentals and quotes (BookingRentalsService, BookingQuotesService) with the real schemas.
 * Needs a LOCAL mongod (standalone is enough). Refuses anything that is not localhost. Drops its own database.
 *   BK_E2E_URI="mongodb://127.0.0.1:27097/" NODE_OPTIONS=--max-old-space-size=3072 \
 *   node node_modules/ts-node/dist/bin.js -r tsconfig-paths/register scripts/e2e-booking-rentals-quotes.ts
 */
import 'reflect-metadata';
import mongoose from 'mongoose';
import { Booking, BookingSchema } from '../src/bookings/schemas/booking.schema';
import { BookableService, BookableServiceSchema } from '../src/bookings/schemas/bookable-service.schema';
import { BookingQuote, BookingQuoteSchema } from '../src/bookings/schemas/booking-quote.schema';
import { BookingRentalsService } from '../src/bookings/booking-rentals.service';
import { BookingQuotesService } from '../src/bookings/booking-quotes.service';

let failed = 0;
const ok = (c: unknown, m: string) => { if (!c) { failed++; console.log('FAIL', m); } else console.log('ok  ', m); };
const fails = async (p: Promise<unknown>) => { try { await p; return false; } catch { return true; } };
const iso = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

async function main() {
  const uri = process.env.BK_E2E_URI || '';
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) throw new Error('BK_E2E_URI must point at a local mongod');
  const conn = await mongoose.createConnection(uri, { dbName: 'bk_rentals_e2e' }).asPromise();
  await conn.dropDatabase();
  const bookingModel: any = conn.model(Booking.name, BookingSchema);
  const serviceModel: any = conn.model(BookableService.name, BookableServiceSchema);
  const quoteModel: any = conn.model(BookingQuote.name, BookingQuoteSchema);
  const storeModel: any = conn.model('Store', new mongoose.Schema({}, { strict: false }));
  await bookingModel.syncIndexes(); await quoteModel.syncIndexes();
  const sellerId = new mongoose.Types.ObjectId().toString();
  const store: any = await storeModel.create({ sellerId, name: 'Rent Shop', baseCurrency: 'USD', isDelete: false, status: 'active' });
  const storeId = String(store._id);
  const other: any = await storeModel.create({ sellerId: new mongoose.Types.ObjectId().toString(), name: 'Other', baseCurrency: 'USD', isDelete: false });
  const db: any = { repositories: { storeModel, bookableServiceModel: serviceModel, bookingModel } };
  const rentals = new BookingRentalsService(db);
  const quotes = new BookingQuotesService(db, quoteModel);

  const svc: any = await serviceModel.create({
    storeId, sellerId, name: 'Camera', slug: 'camera', description: 'x', durationMinutes: 60, price: 20, currency: 'USD', status: 'active', isDelete: false, bookingMode: 'rental',
    rentalUnits: 2, rentalMinDays: 2, rentalMaxDays: 7, rentalDeposit: 50, locationTypes: ['in_person'], capacityPerSlot: 1,
  });
  const sid = String(svc._id);
  const who = { customerName: 'Ali', customerEmail: 'ali@example.com', customerPhone: '+92300111222' };

  // ── rentals
  const q: any = await rentals.quote(storeId, sid, iso(10), iso(13), 1);
  ok(q.data.days === 3 && q.data.subtotal === 60 && q.data.deposit === 50, 'quote: 3 days x 20 = 60, deposit 50');
  ok(await fails(rentals.quote(storeId, sid, iso(10), iso(11), 1)), 'below the minimum days is refused');
  ok(await fails(rentals.quote(storeId, sid, iso(10), iso(30), 1)), 'above the maximum days is refused');
  ok(await fails(rentals.quote(storeId, sid, iso(-3), iso(-1), 1)), 'a start day in the past is refused');
  ok(await fails(rentals.quote(storeId, sid, iso(10), iso(13), 3)), 'more items than owned is refused');
  ok(await fails(rentals.quote(other._id.toString(), sid, iso(10), iso(13), 1)), 'another store cannot see this rental');

  const b1: any = await rentals.book(storeId, sid, { from: iso(10), to: iso(13), quantity: 1, ...who });
  ok(b1.data.subtotal === 60 && b1.data.deposit === 50 && !!b1.data.manageToken, 'rental booked with price, deposit and a manage token');
  const row: any = await bookingModel.findById(b1.data.bookingId).lean();
  ok(row.status === 'confirmed' && row.rentalDays === 3 && row.depositStatus === 'due', 'saved as confirmed, 3 days, deposit due');
  const a: any = await rentals.availability(storeId, sid, iso(9), iso(15));
  const free = Object.fromEntries(a.data.days.map((d: any) => [d.day, d.free]));
  ok(free[iso(9)] === 2 && free[iso(10)] === 1 && free[iso(12)] === 1 && free[iso(13)] === 2, 'availability: 1 free during the rental, back to 2 on the return day');
  await rentals.book(storeId, sid, { from: iso(11), to: iso(14), quantity: 1, ...who, customerEmail: 'b@example.com' });
  ok(await fails(rentals.book(storeId, sid, { from: iso(11), to: iso(13), quantity: 1, ...who, customerEmail: 'c@example.com' })), 'a third rental on full days is refused');
  const ok2: any = await rentals.book(storeId, sid, { from: iso(14), to: iso(16), quantity: 2, ...who, customerEmail: 'd@example.com' });
  ok(!!ok2.data.bookingId, 'a rental starting on the day another returns can take both items');

  // race: 6 customers at once for the last 2 items of a fresh period
  const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => rentals.book(storeId, sid, { from: iso(20), to: iso(23), quantity: 1, ...who, customerEmail: 'r' + i + '@example.com' })));
  const won = results.filter((r) => r.status === 'fulfilled').length;
  const kept = await bookingModel.countDocuments({ serviceId: sid, date: new Date(iso(20) + 'T00:00:00.000Z') });
  ok(kept <= 2, 'race: never more than the 2 items are kept (kept ' + kept + ', returned success ' + won + ')');
  ok(won === kept, 'race: every success matches a saved booking (no phantom success)');

  ok(await fails(rentals.setDeposit(new mongoose.Types.ObjectId().toString(), storeId, b1.data.bookingId, 'held')), 'another seller cannot change the deposit');
  await rentals.setDeposit(sellerId, storeId, b1.data.bookingId, 'held');
  await rentals.setDeposit(sellerId, storeId, b1.data.bookingId, 'returned');
  ok((await bookingModel.findById(b1.data.bookingId).lean() as any).depositStatus === 'returned', 'deposit: due > held > returned');

  // ── quotes
  const req: any = await quotes.request(storeId, null, { customerName: 'Sara', customerEmail: 'sara@example.com', details: 'Wedding photos for 100 guests', serviceId: sid });
  const token = req.data.token;
  ok(/^[a-f0-9]{24}$/.test(token), 'quote request returns a private token');
  ok(await fails(quotes.request(storeId, null, { customerName: 'S', customerEmail: 'bad', details: 'long enough details here' })), 'bad email refused');
  ok(await fails(quotes.request(storeId, null, { customerName: 'S', customerEmail: 's@example.com', details: 'short' })), 'short details refused');
  const list: any = await quotes.list(sellerId, storeId);
  ok(list.data.length === 1 && !('token' in list.data[0]), 'seller sees the request but never the customer link token');
  ok(await fails(quotes.list(new mongoose.Types.ObjectId().toString(), storeId)), 'another seller cannot list quotes');
  const qid = String(list.data[0]._id);
  ok(await fails(quotes.accept(token)), 'accepting before a price is sent is refused');
  ok(await fails(quotes.send(sellerId, storeId, qid, { lines: [{ label: 'x', amount: 0 }] })), 'a zero price is refused');
  await quotes.send(sellerId, storeId, qid, { lines: [{ label: 'Deposit', amount: 100 }, { label: 'On delivery', amount: 200 }], message: 'Includes editing', validDays: 7 });
  const v: any = await quotes.view(token);
  ok(v.data.total === 300 && v.data.status === 'quoted' && v.data.lines.length === 2, 'customer sees both lines, total 300, status quoted');
  await quotes.accept(token);
  ok((await quotes.view(token)).data.status === 'accepted', 'accepted');
  ok(await fails(quotes.accept(token)), 'accepting twice is refused');
  ok(await fails(quotes.decline(token, 'no')), 'declining after accepting is refused');
  const lineId = String((list.data[0] as any)._id ? (await quoteModel.findById(qid).lean() as any).lines[0].id : '');
  await quotes.markLine(sellerId, storeId, qid, lineId, true);
  ok((await quoteModel.findById(qid).lean() as any).lines[0].paid === true, 'seller ticks a payment line as received');
  ok(await fails(quotes.view('0'.repeat(24))), 'unknown token: not found');
  ok(await fails(quotes.view('{"$gt":""}')), 'a query object as token is refused');
  // expiry
  const r2: any = await quotes.request(storeId, null, { customerName: 'Omar', customerEmail: 'omar@example.com', details: 'A second job to expire' });
  const q2 = (await quoteModel.findOne({ token: r2.data.token }).lean() as any)._id;
  await quotes.send(sellerId, storeId, String(q2), { lines: [{ label: 'All', amount: 50 }] });
  await quoteModel.updateOne({ _id: q2 }, { $set: { validUntil: new Date(Date.now() - 1000) } });
  ok((await quotes.view(r2.data.token)).data.status === 'expired', 'an old offer reads as expired');
  ok(await fails(quotes.accept(r2.data.token)), 'an expired offer cannot be accepted');
  // open-request cap per email
  for (let i = 0; i < 5; i++) await quotes.request(storeId, null, { customerName: 'Cap', customerEmail: 'cap@example.com', details: 'request number ' + i + ' details' });
  ok(await fails(quotes.request(storeId, null, { customerName: 'Cap', customerEmail: 'cap@example.com', details: 'one request too many' })), 'a 6th open request per email is refused');

  await conn.dropDatabase(); await conn.close();
  console.log(failed ? '\n' + failed + ' FAILED' : '\nALL OK');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
