/* eslint-disable prettier/prettier */
import { formatStoreDate } from '../common/store-timezone.util';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { storePublicUrl } from '../newsletter/marketing-email.util';
import { BookingQuote, BookingQuoteDocument } from './schemas/booking-quote.schema';
import { isQuoteToken, newQuoteToken, normalizeQuoteLines, quoteState, quoteValidUntil } from './utils/quote.util';

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const MAX_OPEN_PER_EMAIL = 5;

/** Price requests: the customer describes a job, the seller sends a price, the customer accepts from a private link. */
@Injectable()
export class BookingQuotesService {
  private readonly logger = new Logger(BookingQuotesService.name);
  constructor(
    private readonly db: DatabaseService,
    @InjectModel(BookingQuote.name) private readonly model: Model<BookingQuoteDocument>,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private owner(sellerId: string, storeId: string) { return verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId); }

  /** A request from the storefront. Works for guests; a signed-in buyer id is stored when the caller has one. */
  async request(storeId: string, buyerId: string | null, body: any) {
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: { $ne: true } }).select('sellerId name baseCurrency status').lean();
    if (!store || store.status === 'suspended') throw new NotFoundException('Store not found');
    const customerName = clean(body?.customerName, 100);
    const customerEmail = clean(body?.customerEmail, 200).toLowerCase();
    const customerPhone = clean(body?.customerPhone, 30);
    const details = clean(body?.details, 3000);
    if (!customerName) throw new BadRequestException('Enter your name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) throw new BadRequestException('Enter a valid email so we can send you the price.');
    if (details.length < 10) throw new BadRequestException('Tell us a little more about the job (at least 10 characters).');
    let serviceId: string | null = null; let serviceName = '';
    if (body?.serviceId) {
      if (!/^[a-f0-9]{24}$/i.test(String(body.serviceId))) throw new BadRequestException('Unknown service.');
      const svc: any = await this.db.repositories.bookableServiceModel.findOne({ _id: String(body.serviceId), storeId, isDelete: false, status: 'active' }).select('name').lean();
      if (!svc) throw new BadRequestException('Unknown service.');
      serviceId = String(svc._id); serviceName = svc.name;
    }
    const open = await this.model.countDocuments({ storeId, customerEmail, status: { $in: ['requested', 'quoted'] }, isDelete: false });
    if (open >= MAX_OPEN_PER_EMAIL) throw new ConflictException('You already have several open requests with this store. Please wait for their answer.');
    const q = await this.model.create({
      storeId, sellerId: String(store.sellerId), serviceId, serviceName, token: newQuoteToken(), buyerId: buyerId && /^[a-f0-9]{24}$/i.test(buyerId) ? buyerId : null,
      customerName, customerEmail, customerPhone, details, budget: clean(body?.budget, 60), preferredWhen: clean(body?.preferredWhen, 120), address: clean(body?.address, 300),
      currency: store.baseCurrency ?? '',
    });
    void this.tellSeller(store, q, 'New price request', customerName + ' asked for a price' + (serviceName ? ' for ' + serviceName : '') + '.');
    return { success: true, data: { token: q.token } };
  }

  async list(sellerId: string, storeId: string, status?: string) {
    await this.owner(sellerId, storeId);
    const filter: any = { storeId, isDelete: false };
    if (status && ['requested', 'quoted', 'accepted', 'declined', 'expired', 'cancelled'].includes(status)) filter.status = status;
    const rows = await this.model.find(filter).sort({ createdAt: -1 }).limit(300).select('-token').lean();
    return { success: true, data: rows.map((r: any) => ({ ...r, state: quoteState(r) })) };
  }

  private async mine(storeId: string, id: string) {
    if (!/^[a-f0-9]{24}$/i.test(String(id))) throw new NotFoundException('Quote not found');
    const q = await this.model.findOne({ _id: id, storeId, isDelete: false });
    if (!q) throw new NotFoundException('Quote not found');
    return q;
  }

  /** The seller answers with a price. Can be sent again (a new price) while the customer has not accepted. */
  async send(sellerId: string, storeId: string, id: string, body: any) {
    await this.owner(sellerId, storeId);
    const { lines, total } = normalizeQuoteLines(body?.lines);
    const message = clean(body?.message, 2000);
    const validUntil = quoteValidUntil(body?.validDays);
    const r = await this.model.updateOne(
      { _id: id, storeId, isDelete: false, status: { $in: ['requested', 'quoted', 'expired'] } },
      { $set: { lines, total, message, validUntil, status: 'quoted', quotedAt: new Date(), decidedAt: null, declineReason: '' } },
    );
    if (!r.matchedCount) { await this.mine(storeId, id); throw new ConflictException('This request is already closed.'); }
    const q: any = await this.mine(storeId, id);
    void this.mailCustomer(q);
    return { success: true, data: { id: String(q._id), total, validUntil } };
  }

  /** The seller marks one price line as received (a deposit, a stage of a project). */
  async markLine(sellerId: string, storeId: string, id: string, lineId: string, paid: boolean) {
    await this.owner(sellerId, storeId);
    const r = await this.model.updateOne({ _id: id, storeId, isDelete: false, status: 'accepted', 'lines.id': lineId }, { $set: { 'lines.$.paid': paid === true } });
    if (!r.matchedCount) throw new ConflictException('Only an accepted quote has payments to record.');
    return { success: true };
  }

  async close(sellerId: string, storeId: string, id: string) {
    await this.owner(sellerId, storeId);
    const r = await this.model.updateOne({ _id: id, storeId, isDelete: false, status: { $in: ['requested', 'quoted', 'expired'] } }, { $set: { status: 'cancelled', decidedAt: new Date() } });
    if (!r.matchedCount) { await this.mine(storeId, id); throw new ConflictException('Only an open request can be closed.'); }
    return { success: true };
  }

  async linkBooking(sellerId: string, storeId: string, id: string, bookingId: string) {
    await this.owner(sellerId, storeId);
    if (!/^[a-f0-9]{24}$/i.test(String(bookingId))) throw new BadRequestException('Unknown booking.');
    const b = await this.db.repositories.bookingModel.findOne({ _id: bookingId, storeId }).select('_id').lean();
    if (!b) throw new BadRequestException('Unknown booking.');
    const r = await this.model.updateOne({ _id: id, storeId, isDelete: false, status: 'accepted' }, { $set: { bookingId } });
    if (!r.matchedCount) throw new ConflictException('Only an accepted quote can be linked to a booking.');
    return { success: true };
  }

  /** An accepted quote that has no booking yet, with a service to book (used by the one-step "Create booking"). */
  async acceptedForBooking(sellerId: string, storeId: string, id: string) {
    await this.owner(sellerId, storeId);
    const q: any = await this.model.findOne({ _id: id, storeId, isDelete: false, status: 'accepted' }).lean();
    if (!q) throw new ConflictException('Only an accepted quote can become a booking.');
    if (q.bookingId) throw new ConflictException('This quote already has a booking.');
    if (!q.serviceId) throw new BadRequestException('This request has no service. Use New booking and link it.');
    return q;
  }

  /** Links the new booking and gives it the price the customer accepted (the lines already paid count as paid). */
  async attachCreatedBooking(storeId: string, id: string, bookingId: string) {
    const q: any = await this.model.findOne({ _id: id, storeId }).lean();
    if (!q) return;
    const paid = (q.lines ?? []).filter((l: any) => l.paid).reduce((n: number, l: any) => n + Number(l.amount || 0), 0);
    await this.db.repositories.bookingModel.updateOne({ _id: bookingId, storeId }, { $set: { price: q.total, amountPaid: paid, balanceDue: Math.max(0, q.total - paid) } });
    await this.model.updateOne({ _id: id, storeId, bookingId: null }, { $set: { bookingId } });
  }

  // ── The customer's private link ──
  private async byToken(token: string) {
    if (!isQuoteToken(token)) throw new NotFoundException('This link is not valid any more.');
    const q: any = await this.model.findOne({ token, isDelete: false });
    if (!q) throw new NotFoundException('This link is not valid any more.');
    return q;
  }

  async view(token: string) {
    const q = await this.byToken(token);
    const store: any = await this.db.repositories.storeModel.findOne({ _id: q.storeId }).select('name').lean();
    return { success: true, data: {
      storeName: store?.name ?? '', serviceName: q.serviceName, details: q.details, status: quoteState(q), lines: q.lines, total: q.total, currency: q.currency,
      message: q.message, validUntil: q.validUntil, decidedAt: q.decidedAt, createdAt: (q as any).createdAt, declineReason: q.declineReason,
    } };
  }

  async accept(token: string) {
    const q = await this.byToken(token);
    const r = await this.model.updateOne({ _id: q._id, status: 'quoted', validUntil: { $gte: new Date() } }, { $set: { status: 'accepted', decidedAt: new Date() } });
    if (!r.modifiedCount) throw new ConflictException(quoteState(q) === 'expired' ? 'This offer has expired. Please ask the store for a new one.' : 'This offer can not be accepted any more.');
    const store: any = await this.db.repositories.storeModel.findOne({ _id: q.storeId }).select('sellerId name').lean();
    void this.tellSeller(store, q, 'Quote accepted', q.customerName + ' accepted your price of ' + q.currency + ' ' + q.total + '.');
    return { success: true };
  }

  async decline(token: string, reason: string) {
    const q = await this.byToken(token);
    const r = await this.model.updateOne({ _id: q._id, status: 'quoted' }, { $set: { status: 'declined', decidedAt: new Date(), declineReason: clean(reason, 300) } });
    if (!r.modifiedCount) throw new ConflictException('This offer can not be declined any more.');
    const store: any = await this.db.repositories.storeModel.findOne({ _id: q.storeId }).select('sellerId name').lean();
    void this.tellSeller(store, q, 'Quote declined', q.customerName + ' declined your price.');
    return { success: true };
  }

  // ── Messages (never throw into the caller) ──
  private async tellSeller(store: any, q: any, title: string, body: string) {
    try {
      if (!store?.sellerId) return;
      await this.notifications?.notify({ recipientId: String(store.sellerId), recipientRole: 'seller', storeId: String(q.storeId), type: NOTIFICATION_TYPES.BOOKING_CHANGED, title, body, data: { storeId: String(q.storeId), quoteId: String(q._id) } } as any);
    } catch (e: any) { this.logger.warn('Quote note failed: ' + e?.message); }
  }

  private async mailCustomer(q: any) {
    try {
      const store: any = await this.db.repositories.storeModel.findOne({ _id: q.storeId }).select('slug customDomain customDomainStatus name timezone country').lean();
      const base = store ? storePublicUrl(store) ?? '' : '';
      if (!store || !base || !q.customerEmail) return;
      const url = base + '/book?manage=q_' + q.token;
      await this.notifications?.sendCustomerEmail({
        to: q.customerEmail, storeId: String(q.storeId), event: 'booking_quote_sent',
        vars: {
          storeName: store.name ?? '', customerName: q.customerName, serviceName: q.serviceName || 'your request',
          quoteTotal: (q.currency + ' ' + Number(q.total).toLocaleString('en-US', { maximumFractionDigits: 2 })).trim(),
          quoteValidUntil: q.validUntil ? formatStoreDate(q.validUntil, store) : '', quoteUrl: url,
        },
        cta: { label: 'See the price', url },
      } as any);
    } catch (e: any) { this.logger.warn('Quote email failed: ' + e?.message); }
  }
}
