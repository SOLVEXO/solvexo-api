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

const refOf = (bookingId: unknown) => `booking:${String(bookingId)}`;

/**
 * Ratings of finished appointments. New ones are ordinary store reviews (`Rating`, kind 'service'), so the seller sees
 * them with every other review. Rows written before that live in `BookingReview`; they are read alongside, never moved.
 * A hidden review is never public.
 */
@Injectable()
export class BookingReviewsService {
  constructor(private readonly db: DatabaseService, @InjectModel(BookingReview.name) private readonly model: Model<BookingReviewDocument>) {}

  private get ratings(): any { return (this.db.repositories as any).ratingModel; }

  /** A store review in the shape the appointment screens use. */
  private shape(r: any) {
    return {
      _id: r._id, serviceId: r.serviceId, rating: r.rating, comment: r.comments?.[0]?.text ?? '',
      displayName: firstNameOf(r.reviewerName), hidden: r.status !== 'published', createdAt: r.createdAt,
    };
  }

  /** `booking` = the loaded Booking document. Anyone who holds it (owner account or the signed manage link) may review it once it is completed. */
  async state(booking: any) {
    const old: any = await this.model.findOne({ bookingId: String(booking._id) }).lean();
    const now: any = old ? null : await this.ratings.findOne({ storeId: String(booking.storeId), requestRef: refOf(booking._id), isDelete: false }).lean();
    const review = old ? { rating: old.rating, comment: old.comment } : now ? { rating: now.rating, comment: now.comments?.[0]?.text ?? '' } : null;
    return { canReview: booking.status === 'completed' && !review, review };
  }

  async create(booking: any, body: { rating?: unknown; comment?: unknown }) {
    if (booking.status !== 'completed') throw new BadRequestException('You can review an appointment after it has taken place.');
    const rating = Number(body?.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new BadRequestException('Pick a rating from 1 to 5.');
    const comment = String(body?.comment ?? '').trim().slice(0, 500);
    const users: any = (this.db.repositories as any).userModel;
    const user = /^[a-f0-9]{24}$/i.test(String(booking.buyerId)) && users?.findById ? await users.findById(booking.buyerId).select('name').lean() : null;
    const storeId = String(booking.storeId);
    const already = () => new ConflictException('You have already reviewed this appointment.');
    if (!(await this.state(booking)).canReview) throw already();
    try {
      await this.ratings.create({
        userId: null, productId: null, serviceId: String(booking.serviceId), storeId, kind: 'service', source: 'booking',
        requestRef: refOf(booking._id), contactKey: refOf(booking._id),
        reviewerName: firstNameOf(booking.customerName || user?.name),
        rating, comments: comment ? [{ text: comment, createdAt: new Date() }] : [],
        isVerifiedPurchase: true, status: 'published', showOnSite: false,
      });
    } catch (e: any) {
      if (e?.code === 11000) throw already();
      throw e;
    }
    await this.recalcStore(storeId);
    return { success: true };
  }

  private async recalcStore(storeId: string) {
    try {
      const agg = await this.ratings.aggregate([
        { $match: { storeId, isDelete: false, rating: { $ne: null }, status: 'published' } },
        { $group: { _id: null, sum: { $sum: '$rating' }, count: { $sum: 1 } } },
      ]);
      const count = agg[0]?.count ?? 0;
      await (this.db.repositories.storeModel as any).findByIdAndUpdate?.(storeId, { averageRating: count ? Math.round((agg[0].sum / count) * 100) / 100 : 0, reviewCount: count });
    } catch { /* the average is recomputed on the next review anyway */ }
  }

  async publicList(storeId: string, serviceId: string) {
    const oldFilter = { storeId: String(storeId), serviceId: String(serviceId), hidden: false };
    const newFilter = { storeId: String(storeId), serviceId: String(serviceId), kind: 'service', status: 'published', isDelete: false, rating: { $ne: null } };
    const group = [{ $group: { _id: null, sum: { $sum: '$rating' }, count: { $sum: 1 } } }];
    const [oldRows, newRows, oldAgg, newAgg] = await Promise.all([
      this.model.find(oldFilter).sort({ createdAt: -1 }).limit(20).select('rating comment displayName createdAt').lean(),
      this.ratings.find(newFilter).sort({ createdAt: -1 }).limit(20).lean(),
      this.model.aggregate([{ $match: oldFilter }, ...group]),
      this.ratings.aggregate([{ $match: newFilter }, ...group]),
    ]);
    const count = (oldAgg[0]?.count ?? 0) + (newAgg[0]?.count ?? 0);
    const sum = (oldAgg[0]?.sum ?? 0) + (newAgg[0]?.sum ?? 0);
    const reviews = [
      ...(oldRows as any[]),
      ...(newRows as any[]).map((r) => { const x = this.shape(r); return { _id: x._id, rating: x.rating, comment: x.comment, displayName: x.displayName, createdAt: x.createdAt }; }),
    ].sort((a: any, b: any) => +new Date(b.createdAt) - +new Date(a.createdAt)).slice(0, 20);
    return { average: count ? Math.round((sum / count) * 10) / 10 : 0, count, reviews };
  }

  async sellerList(sellerId: string, storeId: string, page = 1) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    const limit = 20; const p = Math.max(1, Math.floor(page) || 1);
    const newFilter = { storeId, kind: 'service', isDelete: false };
    const [oldRows, newRows, oldTotal, newTotal] = await Promise.all([
      this.model.find({ storeId }).sort({ createdAt: -1 }).limit(p * limit).lean(),
      this.ratings.find(newFilter).sort({ createdAt: -1 }).limit(p * limit).lean(),
      this.model.countDocuments({ storeId }),
      this.ratings.countDocuments(newFilter),
    ]);
    const rows = [...(oldRows as any[]), ...(newRows as any[]).map((r) => this.shape(r))]
      .sort((a: any, b: any) => +new Date(b.createdAt) - +new Date(a.createdAt))
      .slice((p - 1) * limit, p * limit);
    const ids = [...new Set(rows.map((r: any) => r.serviceId))];
    const services: any[] = ids.length ? await this.db.repositories.bookableServiceModel.find({ _id: { $in: ids } }).select('name').lean() : [];
    const names = Object.fromEntries(services.map((s) => [String(s._id), s.name]));
    return { items: rows.map((r: any) => ({ ...r, serviceName: names[r.serviceId] ?? 'Deleted service' })), total: oldTotal + newTotal, page: p, limit };
  }

  async setHidden(sellerId: string, storeId: string, id: string, hidden: unknown) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    if (typeof hidden !== 'boolean') throw new BadRequestException('hidden must be true or false');
    const res: any = await this.model.updateOne({ _id: id, storeId }, { $set: { hidden } });
    if (res.matchedCount ?? res.n) return { success: true };
    const next: any = await this.ratings.updateOne({ _id: id, storeId, kind: 'service', isDelete: false }, { $set: { status: hidden ? 'rejected' : 'published' } });
    if (!(next.matchedCount ?? next.n)) throw new NotFoundException('Review not found');
    await this.recalcStore(storeId);
    return { success: true };
  }
}
