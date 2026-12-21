/**
 * Real-MongoDB check of event seat maps: holds, races, claiming by order, ticket seats, refund frees the seat.
 *   MONGO_URI="mongodb://127.0.0.1:27099/solvexo_seats_e2e?replicaSet=rs0"
 *   NODE_OPTIONS=--max-old-space-size=6144 node node_modules/ts-node/dist/bin.js -r tsconfig-paths/register scripts/e2e-ticket-seats.ts
 * Refuses any non-local URI and drops its own database at the end.
 */
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { DatabaseModule } from '../src/database/database.module';
import { DatabaseService } from '../src/database/databaseservice';
import { TicketsService } from '../src/tickets/tickets.service';
import { Ticket, TicketSchema } from '../src/tickets/ticket.schema';
import { TicketSeatHold, TicketSeatHoldSchema } from '../src/tickets/seat-hold.schema';

const uri = process.env.MONGO_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) { console.error('Refusing: MONGO_URI must be local.'); process.exit(2); }
let failed = 0;
const ok = (c: unknown, m: string) => { if (!c) { failed++; console.log('FAIL', m); } else console.log('ok  ', m); };
const rejects = async (p: Promise<unknown>, m: string) => { try { await p; ok(false, m); } catch { ok(true, m); } };

async function main() {
  const mod = await Test.createTestingModule({
    imports: [DatabaseModule, MongooseModule.forFeature([{ name: Ticket.name, schema: TicketSchema }, { name: TicketSeatHold.name, schema: TicketSeatHoldSchema }])],
    providers: [TicketsService],
  }).compile();
  const db = mod.get(DatabaseService);
  const conn = mod.get<Connection>(getConnectionToken());
  const r: any = db.repositories;
  const svc = mod.get(TicketsService);
  await Promise.all(Object.values(conn.models).map((m: any) => m.init().catch(() => undefined)));

  const storeId = new Types.ObjectId(), productId = new Types.ObjectId();
  const S = String(storeId), P = String(productId);
  await r.storeModel.collection.insertOne({ _id: storeId, name: 'Seat Store', slug: 'seat-store', sellerId: 'seller1', isDelete: false, status: 'active', baseCurrency: 'USD' });
  await r.productModel.collection.insertOne({ _id: productId, storeId: S, sellerId: 'seller1', name: 'Concert', slug: 'concert', type: 'digital', isDelete: false, status: 'active',
    digital: { ticket: { enabled: true, startsAt: null, venue: 'Hall', seatSections: [{ id: 'A', name: 'Stalls', rows: 3, seatsPerRow: 4 }] } } });
  const a = String(new Types.ObjectId()), b = String(new Types.ObjectId());

  const map: any = await svc.seatMap(S, P, a);
  ok(map?.sections?.length === 1 && map.taken.length === 0, 'map is visible, nothing taken');
  await rejects(svc.holdSeats(S, P, a, ['A:9:1']), 'a seat outside the map is refused');
  await rejects(svc.holdSeats(S, P, a, ['Z:1:1']), 'an unknown section is refused');
  const h1: any = await svc.holdSeats(S, P, a, ['A:1:1', 'A:1:2']);
  ok(h1.held.length === 2, 'buyer A holds two seats');
  let status = 0;
  try { await svc.holdSeats(S, P, b, ['A:1:2', 'A:1:3']); } catch (e: any) { status = e?.getStatus?.() ?? 0; }
  ok(status === 409, 'buyer B cannot take a held seat (409)');
  ok((await r.productModel.db.collection('ticket_seat_holds').countDocuments({ userId: b })) === 0, 'a refused hold leaves B with nothing');
  const mapB: any = await svc.seatMap(S, P, b);
  ok(mapB.taken.includes('A:1:1') && mapB.taken.includes('A:1:2') && mapB.mine.length === 0, 'B sees them as taken');
  const mapA: any = await svc.seatMap(S, P, a);
  ok(mapA.mine.length === 2 && !mapA.taken.includes('A:1:1'), 'A sees them as hers');
  await svc.holdSeats(S, P, a, ['A:1:1']);
  ok((await svc.seatMap(S, P, b) as any).taken.length === 1, 'changing the choice releases the dropped seat');

  // two buyers race for the same seat
  const c = String(new Types.ObjectId());
  const res = await Promise.allSettled([svc.holdSeats(S, P, b, ['A:2:1']), svc.holdSeats(S, P, c, ['A:2:1'])]);
  ok(res.filter((x) => x.status === 'fulfilled').length === 1, 'a race for one seat has exactly one winner');

  // checkout rule
  await rejects(svc.assertSeatsHeld(S, P, a, 2, 'Concert'), 'cart of 2 with 1 held seat is refused');
  await svc.holdSeats(S, P, a, ['A:1:1', 'A:3:4']);
  await svc.assertSeatsHeld(S, P, a, 2, 'Concert');
  ok(true, 'cart of 2 with 2 held seats passes');

  // order claims the seats (unpaid), then paid order gets tickets with seats
  const itemId = new Types.ObjectId();
  const order = await new r.orderModel({ orderNumber: 'SEAT-1', userId: a, isPaid: false, isDelete: false,
    sellerOrders: [{ storeId: S, sellerId: 'seller1', items: [{ _id: itemId, productId: P, variantId: 'v', type: 'digital', status: 'pending', quantity: 2, price: 10, totalPrice: 20 }] }] }).save({ validateBeforeSave: false });
  await svc.claimSeatsForOrder(order.toObject());
  const claimed: any[] = await conn.collection('ticket_seat_holds').find({ orderItemId: String(itemId) }).toArray();
  ok(claimed.length === 2 && claimed.every((x) => x.expiresAt === null), 'unpaid order keeps its two seats for good');
  await svc.claimSeatsForOrder(order.toObject());
  ok((await conn.collection('ticket_seat_holds').countDocuments({ orderItemId: String(itemId) })) === 2, 'claiming twice changes nothing');
  await r.orderModel.updateOne({ _id: order._id }, { $set: { isPaid: true } });
  await svc.issueForOrder(String(order._id));
  const tickets: any[] = await conn.collection('tickets').find({ orderId: String(order._id) }).sort({ seq: 1 }).toArray();
  ok(tickets.length === 2 && tickets[0].seatId === 'A:1:1' && tickets[1].seatId === 'A:3:4', 'tickets carry the seats in order');
  ok(String(tickets[0].seatLabel).includes('Stalls') && String(tickets[0].seatLabel).includes('Row 1'), 'ticket seat label is readable');

  // a claimed seat stays taken for others, and comes back when the order item is refunded
  ok((await svc.seatMap(S, P, b) as any).taken.includes('A:3:4'), 'sold seats are taken for everyone else');
  await rejects(svc.holdSeats(S, P, b, ['A:3:4']), 'B cannot hold a sold seat');
  await r.orderModel.updateOne({ _id: order._id }, { $set: { 'sellerOrders.0.items.0.status': 'refunded' } });
  const after: any = await svc.seatMap(S, P, b);
  ok(!after.taken.includes('A:3:4') && !after.taken.includes('A:1:1'), 'a refunded order gives its seats back');
  await svc.holdSeats(S, P, b, ['A:3:4']);
  ok(true, 'B can now take the freed seat');

  await conn.dropDatabase();
  await mod.close();
  console.log(failed ? `\n${failed} FAILED` : '\nALL OK');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
