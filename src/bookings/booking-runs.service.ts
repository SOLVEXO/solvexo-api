/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { DatabaseService } from '../database/databaseservice';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { BookingMailerService } from './booking-mailer.service';
import { BookingsService } from './bookings.service';
import { BookingDeparturesService } from './booking-departures.service';

const ACTIVE = ['pending_payment', 'confirmed'];
export const RUN_CANCEL_REASON = 'Not enough travellers booked, so this date will not run.';

/**
 * "Does this trip run?" A date with a minimum number of travellers is decided a set number of hours before it starts:
 * enough seats booked -> it is confirmed and everyone is told; too few -> the date is cancelled, every booking is cancelled,
 * everybody is told and whatever they already paid is marked as owed back (the seller returns it, nothing passes through Solvexo).
 */
@Injectable()
export class BookingRunsService {
  private readonly logger = new Logger(BookingRunsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly bookings: BookingsService,
    private readonly departures: BookingDeparturesService,
    @Optional() private readonly mailer?: BookingMailerService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private get departureModel() { return (this.departures as any).model; }
  private get bookingModel() { return this.db.repositories.bookingModel; }
  private get serviceModel() { return this.db.repositories.bookableServiceModel; }

  /** Decides every date whose decision time has come. Safe to run often: a date is decided once (atomic claim). */
  async decideDue(now = new Date()): Promise<{ confirmed: number; cancelled: number }> {
    const horizon = new Date(now.getTime() + 91 * 86_400_000);
    const candidates: any[] = await this.departureModel
      .find({ isDelete: false, status: 'open', minSeats: { $gt: 0 }, runDecision: 'pending', date: { $lte: horizon } })
      .limit(500).lean();
    const zones = new Map<string, string>();
    let confirmed = 0; let cancelled = 0;
    for (const dep of candidates) {
      const start = await this.bookings.instantOf({ storeId: dep.storeId, date: dep.date }, dep.startTime, zones);
      if (start.getTime() - (dep.decideHoursBefore ?? 72) * 3_600_000 > now.getTime()) continue;
      const taken = (await this.departures.seatsTaken([String(dep._id)]))[String(dep._id)] ?? 0;
      const enough = taken >= dep.minSeats;
      const claim = await this.departureModel.updateOne(
        { _id: dep._id, runDecision: 'pending' },
        { $set: { runDecision: enough ? 'confirmed' : 'cancelled', decidedAt: now, ...(enough ? {} : { status: 'cancelled' }) } },
      );
      if (!claim.modifiedCount) continue;
      try {
        if (enough) { await this.announceRun(dep); confirmed += 1; }
        else { await this.cancelRun(dep); cancelled += 1; }
      } catch (e: any) { this.logger.warn(`Run decision follow-up failed for departure ${dep._id}: ${e?.message}`); }
    }
    return { confirmed, cancelled };
  }

  /** The seller does not wait for the clock: confirm the trip now (even with few travellers) or cancel it now. */
  async decideNow(sellerId: string, storeId: string, serviceId: string, id: string, action: string) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    if (action !== 'confirm' && action !== 'cancel') throw new BadRequestException('Choose confirm or cancel.');
    const dep: any = await this.departureModel.findOne({ _id: id, storeId, serviceId, isDelete: false }).lean();
    if (!dep) throw new NotFoundException('Departure not found');
    if (dep.runDecision && dep.runDecision !== 'pending') throw new BadRequestException(dep.runDecision === 'cancelled' ? 'This date was already cancelled.' : 'This date was already confirmed.');
    const confirm = action === 'confirm';
    const claim = await this.departureModel.updateOne({ _id: dep._id, runDecision: 'pending' }, { $set: { runDecision: confirm ? 'confirmed' : 'cancelled', decidedAt: new Date(), ...(confirm ? {} : { status: 'cancelled' }) } });
    if (!claim.modifiedCount) throw new BadRequestException('This date was just decided. Refresh the page.');
    if (confirm) await this.announceRun(dep); else await this.cancelRun(dep);
    return { success: true, data: { runDecision: confirm ? 'confirmed' : 'cancelled' } };
  }

  private async liveBookings(dep: any): Promise<any[]> {
    return this.bookingModel.find({ departureId: String(dep._id), status: { $in: ACTIVE } });
  }

  private async announceRun(dep: any) {
    const service: any = await this.serviceModel.findById(dep.serviceId).select('name').lean();
    for (const b of await this.liveBookings(dep)) void this.mailer?.send('booking_run_confirmed', b, service);
    await this.tellSeller(dep, service, 'Trip confirmed', `${service?.name ?? 'Your trip'} on ${new Date(dep.date).toDateString()} has enough travellers and will run.`);
  }

  private async cancelRun(dep: any) {
    const service: any = await this.serviceModel.findById(dep.serviceId).select('name').lean();
    let refunds = 0;
    for (const b of await this.liveBookings(dep)) {
      const paid = Number(b.amountPaid ?? 0) - Number(b.refundedAmount ?? 0);
      // Money sent by transfer goes back by transfer: the seller sees how much and marks it returned.
      if (b.paymentProvider === 'pay_later' && paid > 0) { (b as any).refundDue = Math.round(paid * 100) / 100; b.refundStatus = 'manual'; refunds += 1; }
      await this.bookings.releaseBookingSlot(b, 'cancelled_by_seller', RUN_CANCEL_REASON);
      void this.notifications?.notify({
        recipientId: b.buyerId, recipientRole: 'user', type: NOTIFICATION_TYPES.BOOKING_CANCELLED, title: 'Trip cancelled',
        body: `${service?.name ?? 'Your trip'} on ${new Date(b.date).toDateString()} will not run: not enough travellers booked.`,
        data: { bookingId: String(b._id) },
      } as any)?.catch?.(() => {});
      void this.mailer?.send('booking_cancelled', b, service, RUN_CANCEL_REASON);
    }
    await this.tellSeller(dep, service, 'Trip cancelled', `${service?.name ?? 'A trip'} on ${new Date(dep.date).toDateString()} did not reach ${dep.minSeats} travellers and was cancelled.${refunds ? ` ${refunds} customer(s) paid something: see "Refund due" in Bookings.` : ''}`);
  }

  private async tellSeller(dep: any, _service: any, title: string, body: string) {
    try {
      const svc: any = await this.serviceModel.findById(dep.serviceId).select('sellerId').lean();
      if (!svc?.sellerId) return;
      await this.notifications?.notify({
        recipientId: String(svc.sellerId), recipientRole: 'seller', storeId: String(dep.storeId), type: NOTIFICATION_TYPES.BOOKING_CHANGED,
        title, body, data: { storeId: String(dep.storeId), serviceId: String(dep.serviceId), departureId: String(dep._id) },
      } as any);
    } catch (e: any) { this.logger.warn(`Seller alert failed for departure ${dep._id}: ${e?.message}`); }
  }
}
