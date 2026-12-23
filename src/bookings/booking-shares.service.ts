/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../database/databaseservice';
import { verifyBookingManageToken } from '../common/booking-manage-token.util';
import { snapshotPaymentInstructions } from '../common/payment-instructions.util';
import { buildPaymentRequest } from './utils/payment-request.util';
import { isShareToken, newShareToken, planShares, remainingToShare, ShareInput } from './utils/share-split.util';

const OPEN = ['awaiting', 'submitted', 'rejected'];

/**
 * A group leader who booked for several people can ask the others to pay their own part: each gets a link with their amount, the
 * seller's payment details and a box for the receipt. The seller approves each receipt like any other payment. No money passes
 * through Solvexo and the booking price never changes: shares only collect what the booking already owes.
 */
@Injectable()
export class BookingSharesService {
  constructor(private readonly db: DatabaseService) {}

  private get bookingModel() { return this.db.repositories.bookingModel; }

  private async byManageToken(token: string) {
    const id = verifyBookingManageToken(token);
    const booking = id ? await this.bookingModel.findById(id) : null;
    if (!booking) throw new NotFoundException('This link is not valid any more.');
    return booking;
  }

  async createByToken(token: string, shares: ShareInput[]) {
    return this.create(await this.byManageToken(token), shares);
  }

  async createForBuyer(buyerId: string, bookingId: string, shares: ShareInput[], storeId?: string) {
    const booking = await this.bookingModel.findOne({ _id: bookingId, buyerId, ...(storeId ? { storeId } : {}) });
    if (!booking) throw new NotFoundException('Booking not found');
    return this.create(booking, shares);
  }

  private async create(booking: any, shares: ShareInput[]) {
    if (!['confirmed', 'completed'].includes(booking.status)) throw new ConflictException('Payments can be shared once the booking is confirmed.');
    const remaining = remainingToShare(booking.balanceDue, booking.payments);
    const existingOpen = (booking.payments ?? []).filter((p: any) => p.kind === 'share' && OPEN.includes(p.status)).length;
    let planned;
    try { planned = planShares(shares, remaining, existingOpen); } catch (e: any) { throw new BadRequestException(e.message); }
    const instructions = await snapshotPaymentInstructions(this.db, String(booking.storeId));
    if (!instructions.length) throw new BadRequestException('This store has not set up payment details yet. Please contact the store.');
    const requests = planned.map((s) => ({
      ...buildPaymentRequest({ kind: 'share' as any, amount: s.amount, dueAt: booking.balanceDueAt ?? null, instructions, by: 'manage-link' }),
      payerName: s.payerName, payerEmail: s.payerEmail, shareToken: newShareToken(),
    }));
    // The balance can move at the same time (another share, a seller approval): the push only happens when it is still what we read.
    const r = await this.bookingModel.updateOne(
      { _id: booking._id, status: { $in: ['confirmed', 'completed'] }, balanceDue: booking.balanceDue },
      { $push: { payments: { $each: requests } } },
    );
    if (!r.modifiedCount) throw new ConflictException('This booking just changed, please reload and try again.');
    return { success: true, data: requests.map((q) => ({ payerName: q.payerName, amount: q.amount, shareToken: q.shareToken })) };
  }

  /** The leader takes back a request nobody has paid yet. */
  async voidByToken(token: string, paymentId: string) {
    const booking = await this.byManageToken(token);
    const r = await this.bookingModel.updateOne(
      { _id: booking._id, payments: { $elemMatch: { _id: paymentId, kind: 'share', status: 'awaiting' } } },
      { $set: { 'payments.$.status': 'void' }, $push: { 'payments.$.audit': { at: new Date(), action: 'voided', by: 'manage-link', note: '' } } },
    );
    if (!r.modifiedCount) throw new ConflictException('That request can no longer be cancelled.');
    return { success: true };
  }

  async findByShareToken(shareToken: string) {
    if (!isShareToken(shareToken)) throw new NotFoundException('This link is not valid any more.');
    const booking: any = await this.bookingModel.findOne({ 'payments.shareToken': shareToken });
    if (!booking) throw new NotFoundException('This link is not valid any more.');
    const payment = booking.payments.find((p: any) => p.shareToken === shareToken);
    return { booking, payment };
  }

  /** What the person who was asked to pay sees: how much, to whom, and the state of their receipt. Nothing about the other people. */
  async viewShare(shareToken: string) {
    const { booking, payment } = await this.findByShareToken(shareToken);
    const [service, store]: any[] = await Promise.all([
      this.db.repositories.bookableServiceModel.findById(booking.serviceId).select('name').lean(),
      this.db.repositories.storeModel.findById(booking.storeId).select('name').lean(),
    ]);
    return {
      success: true,
      data: {
        storeName: store?.name ?? '', serviceName: service?.name ?? 'Appointment', date: booking.date, startTime: booking.startTime,
        currency: booking.currency, bookingStatus: booking.status, leaderName: booking.customerName ?? null,
        payment: {
          id: String(payment._id), kind: 'share', amount: payment.amount, dueAt: payment.dueAt ?? null, status: payment.status,
          instructions: payment.instructions ?? [], reference: payment.reference ?? null, senderName: payment.senderName ?? null,
          submissionsLeft: Math.max(0, 5 - (payment.submissionCount ?? 0)), rejectionReason: payment.status === 'rejected' ? payment.rejectionReason ?? null : null,
          hasProof: !!payment.proof, paidAt: payment.paidAt ?? null, payerName: payment.payerName ?? null,
        },
      },
    };
  }
}
