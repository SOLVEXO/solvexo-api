/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { BookingReview, BookingReviewDocument } from './schemas/booking-review.schema';

export const firstNameOf = (name: unknown): string => {
  const first = String(name ?? '').trim().split(/\s+/)[0] ?? '';
  return first && first.toLowerCase() !== 'guest' ? first.slice(0, 30) : 'Customer';
};

/** Ratings of finished appointments: a customer writes one (account or manage link), the public sees the visible ones, the seller can hide any. */
@Injectable()
export class BookingReviewsService {
  constructor(private readonly db: DatabaseService, @InjectModel(BookingReview.name) private readonly model: Model<BookingReviewDocument>) {}

  /** `booking` = the loaded Booking document. Anyone who holds it (owner account or the signed manage link) may review it once it is completed. */
  async state(booking: any) {
    const review: any = await this.model.findOne({ bookingId: String(booking._id) }).lean();
    return { canReview: booking.status === 'completed' && !review, review: review ? { rating: review.rating, comment: review.comment } : null };
  }

  async create(booking: any, body: { rating?: unknown; comment?: unknown }) {
    if (booking.status !== 'completed') throw new BadRequestException('You can review an appointment after it has taken place.');
    const rating = Number(body?.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new BadRequestException('Pick a rating from 1 to 5.');
    const comment = String(body?.comment ?? '').trim().slice(0, 500);
    const users: any = (this.db.repositories as any).userModel;
    const user = /^[a-f0-9]{24}$/i.test(String(booking.buyerId)) && users?.findById ? await users.findById(booking.buyerId).select('name').lean() : null;
    try {
      await this.model.create({
        storeId: String(booking.storeId), serviceId: String(booking.serviceId), bookingId: String(booking._id), providerId: booking.providerId ?? null,
        rating, comment, displayName: firstNameOf(booking.customerName || user?.name),
      });
    } catch (e: any) {
      if (e?.code === 11000) throw new ConflictException('You have already reviewed this appointment.');
      throw e;
    }
    return { success: true };
  }

  async publicList(storeId: string, serviceId: string) {
    const filter = { storeId: String(storeId), serviceId: String(serviceId), hidden: false };
    const [rows, agg] = await Promise.all([
      this.model.find(filter).sort({ createdAt: -1 }).limit(20).select('rating comment displayName createdAt').lean(),
      this.model.aggregate([{ $match: filter }, { $group: { _id: null, avg: { $avg: '$rating' }, count: { $sum: 1 } } }]),
    ]);
    const a = agg[0];
    return { average: a ? Math.round(a.avg * 10) / 10 : 0, count: a?.count ?? 0, reviews: rows };
  }

  async sellerList(sellerId: string, storeId: string, page = 1) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    const limit = 20; const skip = (Math.max(1, Math.floor(page) || 1) - 1) * limit;
    const [rows, total] = await Promise.all([
      this.model.find({ storeId }).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.model.countDocuments({ storeId }),
    ]);
    const ids = [...new Set(rows.map((r: any) => r.serviceId))];
    const services: any[] = ids.length ? await this.db.repositories.bookableServiceModel.find({ _id: { $in: ids } }).select('name').lean() : [];
    const names = Object.fromEntries(services.map((s) => [String(s._id), s.name]));
    return { items: rows.map((r: any) => ({ ...r, serviceName: names[r.serviceId] ?? 'Deleted service' })), total, page, limit };
  }

  async setHidden(sellerId: string, storeId: string, id: string, hidden: unknown) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    if (typeof hidden !== 'boolean') throw new BadRequestException('hidden must be true or false');
    const res: any = await this.model.updateOne({ _id: id, storeId }, { $set: { hidden } });
    if (!(res.matchedCount ?? res.n)) throw new NotFoundException('Review not found');
    return { success: true };
  }
}
