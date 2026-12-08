import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { randomInt } from 'crypto';
import { DatabaseService } from '../database/databaseservice';
import { Ticket, TicketDocument } from './ticket.schema';

const DEAD_ITEM = ['cancelled', 'refunded'];
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I: staff type codes by hand
const MAX_TICKETS_PER_ITEM = 100;

export const generateTicketCode = (): string => {
  let s = '';
  for (let i = 0; i < 12; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `TK-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
};
/** Staff may type it with spaces, dashes or any case (or scan it): everything is brought back to TK-XXXX-XXXX-XXXX. */
export const normalizeTicketCode = (raw: unknown): string => {
  const flat = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40);
  return /^TK[A-Z0-9]{12}$/.test(flat) ? `TK-${flat.slice(2, 6)}-${flat.slice(6, 10)}-${flat.slice(10)}` : flat;
};

export type CheckInResult =
  | { result: 'ok'; ticket: TicketInfo }
  | { result: 'already_used'; ticket: TicketInfo }
  | { result: 'void' | 'not_found'; ticket?: TicketInfo };

export interface TicketInfo { id: string; code: string; seq: number; productId: string; productName: string; holder: string | null; startsAt: Date | null; venue: string | null; usedAt: Date | null }

@Injectable()
export class TicketsService {
  constructor(private readonly db: DatabaseService, @InjectModel(Ticket.name) readonly ticketModel: Model<TicketDocument>) {}

  // ---------------- issuing ----------------

  /** Tickets for every paid, live item of this order that sells tickets (one per unit). Idempotent. Returns how many were created. */
  async issueForOrder(orderId: string): Promise<number> {
    const { orderModel, productModel } = this.db.repositories;
    const order: any = await orderModel.findOne({ _id: orderId, isPaid: true, isDelete: false }).lean();
    if (!order) return 0;
    let created = 0;
    for (const so of order.sellerOrders ?? []) {
      const storeId = String(so.storeId);
      for (const item of so.items ?? []) {
        if (item.type !== 'digital' || DEAD_ITEM.includes(item.status)) continue;
        const p: any = await productModel.findOne({ _id: item.productId, storeId }).select('digital.ticket').lean();
        if (!p?.digital?.ticket?.enabled) continue;
        const qty = Math.max(1, Math.min(MAX_TICKETS_PER_ITEM, Math.floor(Number(item.quantity) || 1)));
        for (let seq = 1; seq <= qty; seq++) created += await this.createOne(storeId, String(item.productId), String(order.userId), String(order._id), String(item._id), seq);
      }
    }
    return created;
  }

  private async createOne(storeId: string, productId: string, customerId: string, orderId: string, orderItemId: string, seq: number): Promise<number> {
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        await this.ticketModel.create({ storeId, productId, customerId, orderId, orderItemId, seq, code: generateTicketCode() });
        return 1;
      } catch (e: any) {
        if (e?.code !== 11000) throw e;
        if (!JSON.stringify(e?.keyPattern ?? e?.message ?? '').includes('code')) return 0; // this seat already has its ticket
      }
    }
    return 0;
  }

  // ---------------- state ----------------

  /** Item statuses of the given orders, so a cancelled / refunded order voids its tickets without anyone having to update them. */
  private async deadItems(orderIds: string[]): Promise<Set<string>> {
    const dead = new Set<string>();
    if (!orderIds.length) return dead;
    const orders: any[] = await this.db.repositories.orderModel.find({ _id: { $in: orderIds } }).select('isDelete sellerOrders.items._id sellerOrders.items.status').lean();
    for (const o of orders) for (const so of o.sellerOrders ?? []) for (const it of so.items ?? []) if (o.isDelete || DEAD_ITEM.includes(it.status)) dead.add(String(it._id));
    return dead;
  }

  private async infoFor(rows: any[], storeId: string): Promise<Map<string, TicketInfo>> {
    const productIds = [...new Set(rows.map((r) => String(r.productId)))];
    const userIds = [...new Set(rows.map((r) => String(r.customerId)))];
    const [products, users]: any[] = await Promise.all([
      this.db.repositories.productModel.find({ _id: { $in: productIds }, storeId }).select('name digital.ticket').lean(),
      this.db.repositories.userModel.find({ _id: { $in: userIds } }).select('name').lean(),
    ]);
    const pm = new Map<string, any>(products.map((p: any) => [String(p._id), p]));
    const um = new Map<string, any>(users.map((u: any) => [String(u._id), u]));
    return new Map(rows.map((r) => {
      const p = pm.get(String(r.productId));
      return [String(r._id), {
        id: String(r._id), code: r.code, seq: r.seq, productId: String(r.productId), productName: p?.name ?? 'Deleted product',
        holder: um.get(String(r.customerId))?.name ?? null, startsAt: p?.digital?.ticket?.startsAt ?? null, venue: p?.digital?.ticket?.venue || null, usedAt: r.usedAt ?? null,
      }];
    }));
  }

  // ---------------- buyer ----------------

  async listMine(storeId: string, customerId: string) {
    await this.backfillFor(storeId, customerId);
    const rows: any[] = await this.ticketModel.find({ storeId, customerId }).sort({ createdAt: -1 }).limit(500).lean();
    const [info, dead] = await Promise.all([this.infoFor(rows, storeId), this.deadItems([...new Set(rows.map((r) => String(r.orderId)))])]);
    return rows.map((r) => ({ ...info.get(String(r._id)), status: dead.has(String(r.orderItemId)) ? 'void' : r.status }));
  }

  /** Orders paid before the ticket switch existed (or when an event hook was missed): make the buyer's tickets on first view. */
  private async backfillFor(storeId: string, customerId: string): Promise<void> {
    const orders: any[] = await this.db.repositories.orderModel.find({ userId: customerId, isPaid: true, isDelete: false, 'sellerOrders.storeId': storeId }).select('_id').limit(100).lean();
    for (const o of orders) await this.issueForOrder(String(o._id));
  }

  // ---------------- seller / door staff ----------------

  /** Door check-in: valid once, atomic (two scanners cannot both admit the same ticket). */
  async checkIn(storeId: string, rawCode: string, by: string): Promise<CheckInResult> {
    const code = normalizeTicketCode(rawCode);
    if (!code) return { result: 'not_found' };
    const t: any = await this.ticketModel.findOne({ storeId, code }).lean();
    if (!t) return { result: 'not_found' };
    const info = (await this.infoFor([t], storeId)).get(String(t._id))!;
    if ((await this.deadItems([String(t.orderId)])).has(String(t.orderItemId))) return { result: 'void', ticket: info };
    const claimed = await this.ticketModel.updateOne({ _id: t._id, status: 'issued' }, { $set: { status: 'used', usedAt: new Date(), usedBy: by } });
    if (claimed.modifiedCount) return { result: 'ok', ticket: { ...info, usedAt: new Date() } };
    const fresh: any = await this.ticketModel.findOne({ _id: t._id }).lean();
    return { result: 'already_used', ticket: { ...info, usedAt: fresh?.usedAt ?? info.usedAt } };
  }

  /** Undo a wrong scan (staff tapped the wrong ticket). */
  async undoCheckIn(storeId: string, id: string): Promise<boolean> {
    const res = await this.ticketModel.updateOne({ _id: id, storeId, status: 'used' }, { $set: { status: 'issued', usedAt: null, usedBy: null } });
    return res.modifiedCount > 0;
  }

  async stats(storeId: string, productId: string) {
    const rows: any[] = await this.ticketModel.find({ storeId, productId }).select('status orderId orderItemId').lean();
    const dead = await this.deadItems([...new Set(rows.map((r) => String(r.orderId)))]);
    let valid = 0, used = 0, voided = 0;
    for (const r of rows) { if (dead.has(String(r.orderItemId))) voided++; else if (r.status === 'used') used++; else valid++; }
    return { total: rows.length, notYetUsed: valid, checkedIn: used, void: voided };
  }

  async listForStore(storeId: string, productId: string | undefined, pg: { page: number; limit: number; skip: number }) {
    const filter: any = { storeId, ...(productId ? { productId } : {}) };
    const [rows, total]: any[] = await Promise.all([
      this.ticketModel.find(filter).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).lean(),
      this.ticketModel.countDocuments(filter),
    ]);
    const [info, dead] = await Promise.all([this.infoFor(rows, storeId), this.deadItems([...new Set<string>(rows.map((r: any) => String(r.orderId)))])]);
    return { items: rows.map((r: any) => ({ ...info.get(String(r._id)), status: dead.has(String(r.orderItemId)) ? 'void' : r.status })), total, page: pg.page, limit: pg.limit };
  }
}
