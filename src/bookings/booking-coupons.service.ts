/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { BookingCoupon, BookingCouponDocument } from './schemas/booking-coupon.schema';
import { CouponInputDto } from './dto/coupon.dto';
import { couponDiscount, couponProblem, generateCertificateCode, normalizeCouponCode } from './utils/coupon.util';

export interface AppliedCoupon { couponId: string; couponCode: string; couponDiscount: number }
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Discount codes and gift certificates for appointments. The seller creates them; a customer types one when booking. */
@Injectable()
export class BookingCouponsService {
  constructor(
    private readonly db: DatabaseService,
    @InjectModel(BookingCoupon.name) private readonly model: Model<BookingCouponDocument>,
  ) {}

  private owner(sellerId: string, storeId: string) { return verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId); }

  async list(sellerId: string, storeId: string) {
    await this.owner(sellerId, storeId);
    return { success: true, data: await this.model.find({ storeId, isDelete: false }).sort({ createdAt: -1 }).limit(500).lean() };
  }

  private async cleanServiceIds(storeId: string, ids: string[] | undefined): Promise<string[]> {
    const unique = [...new Set((ids ?? []).map(String))];
    if (!unique.length) return [];
    const found = await this.db.repositories.bookableServiceModel.countDocuments({ _id: { $in: unique }, storeId, isDelete: false });
    if (found !== unique.length) throw new BadRequestException('One of the chosen services does not belong to this store.');
    return unique;
  }

  private dates(dto: CouponInputDto) {
    const startsAt = dto.startsAt ? new Date(dto.startsAt) : null;
    const endsAt = dto.endsAt ? new Date(dto.endsAt) : null;
    if (startsAt && endsAt && endsAt <= startsAt) throw new BadRequestException('The end date must be after the start date.');
    return { startsAt, endsAt };
  }

  async create(sellerId: string, storeId: string, dto: CouponInputDto) {
    await this.owner(sellerId, storeId);
    const kind = dto.kind ?? 'percent';
    const value = Number(dto.value);
    if (!(value > 0)) throw new BadRequestException('Enter an amount more than zero.');
    if (kind === 'percent' && value > 100) throw new BadRequestException('A percentage can be at most 100.');
    const code = dto.code ? normalizeCouponCode(dto.code) : kind === 'certificate' ? generateCertificateCode() : '';
    if (code.length < 4) throw new BadRequestException('The code needs at least 4 letters or digits.');
    try {
      const doc = await this.model.create({
        storeId, sellerId, code, kind, value: round2(value), balance: kind === 'certificate' ? round2(value) : 0,
        minPrice: dto.minPrice ?? 0, serviceIds: await this.cleanServiceIds(storeId, dto.serviceIds), maxUses: Math.floor(dto.maxUses ?? 0),
        note: dto.note?.trim() || null, recipientEmail: dto.recipientEmail?.trim().toLowerCase() || null, status: dto.status ?? 'active', ...this.dates(dto),
      });
      return { success: true, data: doc };
    } catch (e: any) {
      if (e?.code === 11000) throw new ConflictException('That code already exists.');
      throw e;
    }
  }

  async update(sellerId: string, storeId: string, id: string, dto: CouponInputDto) {
    await this.owner(sellerId, storeId);
    const doc = await this.model.findOne({ _id: id, storeId, isDelete: false });
    if (!doc) throw new NotFoundException('Code not found');
    // What a code is worth cannot change once it exists: customers may already have it. Everything else can.
    if (dto.serviceIds !== undefined) doc.serviceIds = await this.cleanServiceIds(storeId, dto.serviceIds);
    if (dto.minPrice !== undefined) doc.minPrice = dto.minPrice;
    if (dto.maxUses !== undefined) doc.maxUses = Math.floor(dto.maxUses);
    if (dto.note !== undefined) doc.note = dto.note.trim() || null;
    if (dto.recipientEmail !== undefined) doc.recipientEmail = dto.recipientEmail.trim().toLowerCase() || null;
    if (dto.status !== undefined) doc.status = dto.status;
    if (dto.startsAt !== undefined || dto.endsAt !== undefined) {
      const d = this.dates({ startsAt: dto.startsAt !== undefined ? dto.startsAt : doc.startsAt?.toISOString() ?? null, endsAt: dto.endsAt !== undefined ? dto.endsAt : doc.endsAt?.toISOString() ?? null });
      doc.startsAt = d.startsAt; doc.endsAt = d.endsAt;
    }
    await doc.save();
    return { success: true, data: doc };
  }

  async remove(sellerId: string, storeId: string, id: string) {
    await this.owner(sellerId, storeId);
    const r = await this.model.updateOne({ _id: id, storeId, isDelete: false }, { $set: { isDelete: true, status: 'inactive' } });
    if (!r.matchedCount) throw new NotFoundException('Code not found');
    return { success: true };
  }

  /** What a code would take off, without using it. Used by the price quote: a bad code is an answer, not an error. */
  async preview(storeId: string, rawCode: unknown, serviceId: string, price: number): Promise<{ discount: number; code: string } | { error: string } | null> {
    const code = normalizeCouponCode(rawCode);
    if (!code) return null;
    const c: any = await this.model.findOne({ storeId, code, isDelete: false }).lean();
    if (!c) return { error: 'That code is not valid.' };
    const problem = couponProblem(c, { serviceId, price });
    if (problem) return { error: problem };
    return { discount: couponDiscount(c, price), code: c.code };
  }

  /** Uses the code for a booking: one atomic update, so two customers cannot spend the same certificate or the last use twice. */
  async redeem(storeId: string, rawCode: unknown, serviceId: string, price: number): Promise<AppliedCoupon | null> {
    const code = normalizeCouponCode(rawCode);
    if (!code) return null;
    const c: any = await this.model.findOne({ storeId, code, isDelete: false }).lean();
    if (!c) throw new BadRequestException('That code is not valid.');
    const problem = couponProblem(c, { serviceId, price });
    if (problem) throw new BadRequestException(problem);
    const discount = couponDiscount(c, price);
    if (!(discount > 0)) return null;
    const filter: any = { _id: c._id, status: 'active', isDelete: false };
    if (c.maxUses > 0) filter.usedCount = { $lt: c.maxUses };
    const update: any = { $inc: { usedCount: 1 } };
    if (c.kind === 'certificate') { filter.balance = { $gte: discount }; update.$inc.balance = -discount; }
    const r = await this.model.updateOne(filter, update);
    if (!r.modifiedCount) throw new ConflictException('That code was just used up. Please try again.');
    return { couponId: String(c._id), couponCode: c.code, couponDiscount: discount };
  }

  /** A booking that used a code was cancelled before it happened: the use (and a certificate's money) goes back. */
  async release(booking: { couponId?: string | null; couponDiscount?: number }): Promise<void> {
    if (!booking?.couponId || !(Number(booking.couponDiscount) > 0)) return;
    const c: any = await this.model.findById(booking.couponId).select('kind').lean();
    if (!c) return;
    await this.model.updateOne({ _id: booking.couponId }, { $inc: { usedCount: -1, ...(c.kind === 'certificate' ? { balance: Number(booking.couponDiscount) } : {}) } });
  }
}
