/**
 * Real-MongoDB check of door check-in for appointments (BookingsService.checkIn / undoCheckIn / ensureCheckInCode).
 * Needs a LOCAL replica-set mongod; pass its URI. Refuses anything that is not localhost. Drops its own database.
 *   BK_E2E_URI="mongodb://127.0.0.1:27095/?replicaSet=rs0" NODE_OPTIONS=--max-old-space-size=4096 \
 *   node node_modules/ts-node/dist/bin.js -r tsconfig-paths/register scripts/e2e-booking-checkin.ts
 */
import 'reflect-metadata';
import mongoose from 'mongoose';
import { Booking, BookingSchema } from '../src/bookings/schemas/booking.schema';
import { BookableService, BookableServiceSchema } from '../src/bookings/schemas/bookable-service.schema';
import { BookingsService } from '../src/bookings/bookings.service';

let failed = 0;
const ok = (c: unknown, m: string) => { if (!c) { failed++; console.log('FAIL', m); } else console.log('ok  ', m); };

async function main() {
  const uri = process.env.BK_E2E_URI || '';
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) throw new Error('BK_E2E_URI must point at a local mongod');
  const conn = await mongoose.createConnection(uri, { dbName: 'bk_checkin_e2e' }).asPromise();
  await conn.dropDatabase();
  const bookingModel: any = conn.model(Booking.name, BookingSchema);
  const serviceModel: any = conn.model(BookableService.name, BookableServiceSchema);
  await bookingModel.syncIndexes();
  const storeId = new mongoose.Types.ObjectId().toString();
  const sellerId = new mongoose.Types.ObjectId().toString();
  const storeModel: any = { findOne: async (f: any) => (String(f._id) === storeId && f.sellerId === sellerId ? { _id: storeId } : null) };
  const db: any = { repositories: { bookingModel, bookableServiceModel: serviceModel, storeModel } };
  const svc: any = new BookingsService(db, {} as any, {} as any, {} as any, {} as any, {} as any);

  const service: any = await serviceModel.create({ sellerId, storeId, name: 'Haircut', price: 20, currency: 'USD', durationMinutes: 30, category: 'x' } as any).catch(async () => serviceModel.collection.insertOne({ _id: new mongoose.Types.ObjectId(), sellerId, storeId, name: 'Haircut' }));
  const serviceId = String(service._id ?? service.insertedId);
  const make = (over: any = {}) => bookingModel.create({
    serviceId, sellerId, storeId, buyerId: new mongoose.Types.ObjectId().toString(), date: new Date(), startTime: '10:00', endTime: '10:30',
    price: 20, currency: 'USD', status: 'confirmed', locationType: 'in_person', ...over,
  });

  const a = await make();
  ok(/^BK-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(a.checkInCode), 'a new booking gets a check-in code on first save');
  const b = await make({ buyerId: 'other' });
  ok(a.checkInCode !== b.checkInCode, 'two bookings get different codes');

  const r1: any = await svc.checkIn(sellerId, storeId, a.checkInCode.toLowerCase().replace(/-/g, ' '), 'staff-1');
  ok(r1.data.result === 'ok' && r1.data.booking.serviceName === 'Haircut', 'typed in lower case with spaces: admitted');
  const r2: any = await svc.checkIn(sellerId, storeId, a.checkInCode, 'staff-2');
  ok(r2.data.result === 'already_used' && r2.data.booking.checkedInAt, 'second scan: already used, shows the first time');

  const c = await make({ buyerId: 'c3' });
  const race: any[] = await Promise.all([1, 2, 3, 4, 5].map((i) => svc.checkIn(sellerId, storeId, c.checkInCode, 'scanner-' + i)));
  ok(race.filter((x) => x.data.result === 'ok').length === 1 && race.filter((x) => x.data.result === 'already_used').length === 4, 'five scanners at once: admitted exactly once');

  const cancelled = await make({ buyerId: 'c4', status: 'cancelled_by_buyer' });
  ok(((await svc.checkIn(sellerId, storeId, cancelled.checkInCode, 'x')) as any).data.result === 'void', 'cancelled booking is refused (void)');
  const unpaid = await make({ buyerId: 'c5', status: 'pending_payment' });
  ok(((await svc.checkIn(sellerId, storeId, unpaid.checkInCode, 'x')) as any).data.result === 'void', 'booking still waiting for its advance is refused (void)');
  ok(((await svc.checkIn(sellerId, storeId, 'BK-ZZZZ-ZZZZ', 'x')) as any).data.result === 'not_found', 'unknown code: not found');
  ok(((await svc.checkIn(sellerId, storeId, 'nonsense', 'x')) as any).data.result === 'not_found', 'junk text: not found');

  const other = new mongoose.Types.ObjectId().toString();
  ok(((await svc.checkIn(sellerId, other, a.checkInCode, 'x').catch((e: any) => e.status)) as any) === 403, 'another store cannot use the seller (403)');
  const foreignStore = await bookingModel.create({ ...a.toObject(), _id: new mongoose.Types.ObjectId(), storeId: other, buyerId: 'z', checkInCode: undefined, checkedInAt: null } as any);
  ok(((await svc.checkIn(sellerId, storeId, foreignStore.checkInCode, 'x')) as any).data.result === 'not_found', 'a code of another store is not found here');

  const staffProvider = await svc.checkIn(sellerId, storeId, (await make({ buyerId: 'c6', providerId: 'p1' })).checkInCode, 'st', 'p2').catch((e: any) => e.status);
  ok(staffProvider === 403, 'staff linked to another person cannot admit this booking');

  await svc.undoCheckIn(sellerId, storeId, String(a._id));
  ok(((await svc.checkIn(sellerId, storeId, a.checkInCode, 'x')) as any).data.result === 'ok', 'after undo the same code works again');
  ok((await svc.undoCheckIn(sellerId, storeId, String(b._id)).catch((e: any) => e.status)) === 400, 'undo on a booking that never arrived is refused (400)');

  // an old booking made before codes existed
  const oldId = new mongoose.Types.ObjectId();
  await bookingModel.collection.insertOne({ _id: oldId, serviceId, sellerId, storeId, buyerId: 'old', date: new Date(), startTime: '11:00', endTime: '11:30', price: 1, currency: 'USD', status: 'confirmed', locationType: 'in_person' });
  const oldDoc = await bookingModel.findById(oldId);
  ok(!oldDoc.checkInCode, 'an old booking has no code yet');
  const code = await svc.ensureCheckInCode(oldDoc);
  ok(/^BK-/.test(code) && (await bookingModel.findById(oldId)).checkInCode === code, 'it gets one when first asked, and it is saved');
  ok((await svc.ensureCheckInCode(await bookingModel.findById(oldId))) === code, 'asking again returns the same code');

  await conn.dropDatabase();
  await conn.close();
  console.log(failed ? `\n${failed} FAILED` : '\nALL OK');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
