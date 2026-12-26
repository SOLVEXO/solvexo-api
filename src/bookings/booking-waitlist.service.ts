/* eslint-disable prettier/prettier */
import { loadStoreClock, storeToday } from '../common/store-timezone.util';
import { Injectable, Logger, Optional, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { BookingSlotsService } from './booking-slots.service';
import { BookingMailerService } from './booking-mailer.service';
import { WaitlistEntry, WaitlistEntryDocument } from './schemas/booking-extras.schema';

/** "Tell me when a time opens up". A freed time (cancel / move) on a day someone waits for sends each waiting person ONE e-mail. */
@Injectable()
export class BookingWaitlistService {
  private readonly logger = new Logger(BookingWaitlistService.name);
  constructor(
    private readonly db: DatabaseService,
    @InjectModel(WaitlistEntry.name) private readonly model: Model<WaitlistEntryDocument>,
    @Optional() private readonly slots?: BookingSlotsService,
    @Optional() private readonly mailer?: BookingMailerService,
  ) {}

  async join(buyerId: string, dto: { storeId: string; serviceId: string; date: string; providerId?: string }) {
    const service: any = await this.db.repositories.bookableServiceModel.findOne({ _id: dto.serviceId, storeId: dto.storeId, status: 'active', isDelete: false }).lean();
    if (!service) throw new NotFoundException('Service not found');
    const day = new Date(`${String(dto.date).slice(0, 10)}T00:00:00.000Z`);
    if (isNaN(day.getTime())) throw new BadRequestException('Invalid date');
    if (day.getTime() < storeToday(await loadStoreClock(this.db.repositories.storeModel, dto.storeId)).getTime()) throw new BadRequestException('That day has already passed.');
    const user: any = await this.db.repositories.userModel.findById(buyerId).select('name email contactEmail').lean();
    const email = String(user?.contactEmail || user?.email || '');
    if (!email.includes('@') || email.endsWith('.invalid')) throw new BadRequestException('Add your email first so we can tell you when a time opens.');
    await this.model.updateOne(
      { buyerId, serviceId: dto.serviceId, date: day },
      { $set: { storeId: dto.storeId, providerId: dto.providerId || null, customerName: user?.name ?? null, customerEmail: email, status: 'waiting', notifiedAt: null } },
      { upsert: true },
    );
    return { success: true, message: "You're on the waiting list. We'll email you if a time opens." };
  }

  async mine(buyerId: string, storeId: string) {
    const rows: any[] = await this.model.find({ buyerId, storeId, status: { $in: ['waiting', 'notified'] }, date: { $gte: storeToday(await loadStoreClock(this.db.repositories.storeModel, storeId)) } }).sort({ date: 1 }).lean();
    return { success: true, data: rows };
  }

  async leave(buyerId: string, id: string) {
    await this.model.updateOne({ _id: id, buyerId }, { $set: { status: 'cancelled' } });
    return { success: true };
  }

  async listForSeller(sellerId: string, storeId: string) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    const rows: any[] = await this.model.find({ storeId, status: { $in: ['waiting', 'notified'] }, date: { $gte: storeToday(await loadStoreClock(this.db.repositories.storeModel, storeId)) } }).sort({ date: 1, createdAt: 1 }).limit(300).lean();
    const services: any[] = await this.db.repositories.bookableServiceModel.find({ _id: { $in: [...new Set(rows.map((r) => r.serviceId))] } }).select('name').lean();
    const names = Object.fromEntries(services.map((s) => [String(s._id), s.name]));
    return { success: true, data: rows.map((r) => ({ ...r, serviceName: names[r.serviceId] ?? 'Deleted service' })) };
  }

  /** A booking on `date` was cancelled or moved: if that day has a free time now, e-mail the first waiting people (once each). */
  async onSlotFreed(serviceId: string, date: Date): Promise<number> {
    try {
      if (!this.slots) return 0;
      const day = new Date(`${new Date(date).toISOString().slice(0, 10)}T00:00:00.000Z`);
      const waiting: any[] = await this.model.find({ serviceId, date: day, status: 'waiting' }).sort({ createdAt: 1 }).limit(10).lean();
      if (!waiting.length) return 0;
      const service: any = await this.db.repositories.bookableServiceModel.findOne({ _id: serviceId, status: 'active', isDelete: false }).lean();
      if (!service) return 0;
      let free = (await this.slots.slots(service, day)).length;
      let sent = 0;
      for (const w of waiting) {
        if (free <= 0) break;
        // eslint-disable-next-line no-await-in-loop
        const claim = await this.model.updateOne({ _id: w._id, status: 'waiting' }, { $set: { status: 'notified', notifiedAt: new Date() } });
        if (!claim.modifiedCount) continue;
        void this.mailer?.send('booking_waitlist_open', { storeId: w.storeId, buyerId: w.buyerId, date: w.date, startTime: '', locationType: 'virtual', customerName: w.customerName, customerEmail: w.customerEmail, _id: String(w._id) }, service);
        free -= 1; sent += 1;
      }
      return sent;
    } catch (e: any) {
      this.logger.warn(`waitlist notify failed: ${e?.message}`);
      return 0;
    }
  }
}
