/* eslint-disable prettier/prettier */
import { Injectable, BadRequestException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { ClientNote, ClientNoteDocument } from './schemas/booking-extras.schema';

/** The seller's client book for appointments: who comes, how often, what they spent, who no-shows, and a private note each. */
@Injectable()
export class BookingClientsService {
  constructor(
    private readonly db: DatabaseService,
    @InjectModel(ClientNote.name) private readonly noteModel: Model<ClientNoteDocument>,
  ) {}

  private get bookingModel() { return this.db.repositories.bookingModel; }

  /** The key every booking of one client shares: the account id, or for walk-ins the e-mail / phone they gave. */
  static keyOf(b: { buyerId: string; clientKey?: string | null; customerEmail?: string | null; customerPhone?: string | null }): string {
    if (b.clientKey) return b.clientKey;
    if (String(b.buyerId).startsWith('walkin:')) {
      const email = String(b.customerEmail ?? '').trim().toLowerCase();
      const phone = String(b.customerPhone ?? '').replace(/\D/g, '');
      if (email) return `c:${email}`;
      if (phone) return `p:${phone}`;
    }
    return String(b.buyerId);
  }

  private async identities(rows: any[]): Promise<Record<string, { name: string; email: string; phone: string }>> {
    const ids = [...new Set(rows.map((r) => String(r.buyerId)).filter((id) => /^[a-f0-9]{24}$/i.test(id)))];
    const users: any[] = ids.length ? await this.db.repositories.userModel.find({ _id: { $in: ids } }).select('name email contactEmail phone').lean() : [];
    return Object.fromEntries(users.map((u) => [String(u._id), { name: u.name ?? '', email: u.contactEmail || u.email || '', phone: u.phone ?? '' }]));
  }

  private whoIs(b: any, users: Record<string, { name: string; email: string; phone: string }>) {
    const u = users[String(b.buyerId)];
    return {
      name: b.customerName || u?.name || '',
      email: b.customerEmail || (u?.email && !u.email.endsWith('.invalid') ? u.email : ''),
      phone: b.customerPhone || u?.phone || '',
    };
  }

  async list(sellerId: string, storeId: string, query: { q?: string; page?: number; limit?: number }) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    const rows: any[] = await this.bookingModel.find({ storeId }).sort({ date: -1 }).limit(5000)
      .select('buyerId clientKey customerName customerEmail customerPhone date status amountPaid price').lean();
    const users = await this.identities(rows);
    const byKey = new Map<string, any>();
    for (const b of rows) {
      const key = BookingClientsService.keyOf(b);
      let c = byKey.get(key);
      if (!c) { c = { key, ...this.whoIs(b, users), visits: 0, noShows: 0, cancelled: 0, upcoming: 0, spent: 0, lastVisit: null as Date | null }; byKey.set(key, c); }
      const who = this.whoIs(b, users);
      c.name ||= who.name; c.email ||= who.email; c.phone ||= who.phone;
      if (['confirmed', 'completed'].includes(b.status)) { c.visits += 1; c.spent += Number(b.amountPaid) || 0; if (new Date(b.date).getTime() > Date.now()) c.upcoming += 1; else if (!c.lastVisit || new Date(b.date) > c.lastVisit) c.lastVisit = b.date; }
      if (b.status === 'no_show') c.noShows += 1;
      if (String(b.status).startsWith('cancelled')) c.cancelled += 1;
    }
    let list = [...byKey.values()];
    const q = String(query.q ?? '').trim().toLowerCase();
    if (q) list = list.filter((c) => `${c.name} ${c.email} ${c.phone}`.toLowerCase().includes(q));
    list.sort((a, b) => b.visits - a.visits || String(a.name).localeCompare(String(b.name)));
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const noted = await this.noteModel.find({ storeId, clientKey: { $in: list.slice((page - 1) * limit, page * limit).map((c) => c.key) } }).select('clientKey note').lean();
    const hasNote = new Set(noted.filter((n: any) => n.note).map((n: any) => n.clientKey));
    return { success: true, data: { total: list.length, page, limit, clients: list.slice((page - 1) * limit, page * limit).map((c) => ({ ...c, spent: Math.round(c.spent * 100) / 100, hasNote: hasNote.has(c.key) })) } };
  }

  async detail(sellerId: string, storeId: string, clientKey: string) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    const clean = String(clientKey).slice(0, 200);
    // Every booking carries the client's key (set when it was made); older online bookings fall back to the account id.
    const bookings: any[] = await this.bookingModel.find({ storeId, $or: [{ clientKey: clean }, { buyerId: clean }] })
      .sort({ date: -1, startTime: -1 }).limit(200).lean();
    const users = await this.identities(bookings);
    const serviceIds = [...new Set(bookings.map((b) => b.serviceId))];
    const services: any[] = await this.db.repositories.bookableServiceModel.find({ _id: { $in: serviceIds } }).select('name').lean();
    const names = Object.fromEntries(services.map((s) => [String(s._id), s.name]));
    const note: any = await this.noteModel.findOne({ storeId, clientKey: clean }).lean();
    const who = bookings[0] ? this.whoIs(bookings[0], users) : { name: '', email: '', phone: '' };
    return {
      success: true,
      data: {
        key: clean, ...who, note: note?.note ?? '',
        bookings: bookings.map((b) => ({ _id: String(b._id), serviceName: names[b.serviceId] ?? 'Deleted service', date: b.date, startTime: b.startTime, status: b.status, price: b.price, currency: b.currency, amountPaid: b.amountPaid ?? 0, balanceDue: b.balanceDue ?? 0, answers: b.answers ?? [], people: b.people ?? [] })),
      },
    };
  }

  async saveNote(sellerId: string, storeId: string, clientKey: string, note: string) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    const text = String(note ?? '').slice(0, 4000);
    const key = String(clientKey).slice(0, 200);
    if (!key) throw new BadRequestException('Missing client');
    await this.noteModel.updateOne({ storeId, clientKey: key }, { $set: { note: text, updatedBy: sellerId } }, { upsert: true });
    return { success: true };
  }
}
