/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { DatabaseService } from '../database/databaseservice';
import { UploadService } from '../upload/upload.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { verifyBookingManageToken } from '../common/booking-manage-token.util';
import { assertPaymentProofFile } from '../common/payment-proof-file.util';
import { BookingMailerService } from './booking-mailer.service';
import { BookingsService } from './bookings.service';
import { isShareToken } from './utils/share-split.util';
import { balanceDueInstant, balanceReminderDue, buildPaymentRequest, canApprove, canReject, canSubmitProof, publicPayments } from './utils/payment-request.util';

const PROOF_URL_SECONDS = 300;
const audit = (action: string, by: string, note = '') => ({ at: new Date(), action, by, note });
const OPEN = ['awaiting', 'submitted', 'rejected'];

/**
 * The advance and balance a customer pays the seller BY TRANSFER (bank / Easypaisa / JazzCash), with a receipt the seller checks.
 * No money passes through Solvexo: this only tracks what the customer says they paid and what the seller confirmed. The booking
 * totals (`amountPaid`, `balanceDue`) are moved in one atomic update after a request is claimed, so a double click or a replay
 * can never count a payment twice.
 */
@Injectable()
export class BookingPaymentsService {
  private readonly logger = new Logger(BookingPaymentsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly bookings: BookingsService,
    @Optional() private readonly upload?: UploadService,
    @Optional() private readonly mailer?: BookingMailerService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private get bookingModel() { return this.db.repositories.bookingModel; }
  private get serviceModel() { return this.db.repositories.bookableServiceModel; }

  private paymentOf(booking: any, paymentId: string) {
    const p = (booking.payments ?? []).find((x: any) => String(x._id) === String(paymentId));
    if (!p) throw new NotFoundException('Payment not found');
    return p;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // CUSTOMER: send a receipt
  // ═══════════════════════════════════════════════════════════════════════════

  /** A signed-in customer sends a receipt for their own booking. */
  async submitProofForBuyer(buyerId: string, bookingId: string, paymentId: string, file: any, body: { reference?: string; senderName?: string }, storeId?: string) {
    const booking = await this.bookingModel.findOne({ _id: bookingId, buyerId, ...(storeId ? { storeId } : {}) });
    if (!booking) throw new NotFoundException('Booking not found');
    return this.submitProof(booking, paymentId, file, body, buyerId);
  }

  /** A companion sends a receipt for their own part through the link the group leader gave them. */
  async submitProofByShareToken(shareToken: string, file: any, body: { reference?: string; senderName?: string }) {
    if (!isShareToken(shareToken)) throw new NotFoundException('This link is not valid any more.');
    const booking = await this.bookingModel.findOne({ 'payments.shareToken': shareToken });
    if (!booking) throw new NotFoundException('This link is not valid any more.');
    const payment = (booking.payments as any[]).find((p: any) => p.shareToken === shareToken);
    return this.submitProof(booking, String(payment._id), file, body, 'share-link');
  }

  /** A guest (or anyone with the e-mailed manage link) sends a receipt for the one booking the link belongs to. */
  async submitProofByToken(token: string, paymentId: string, file: any, body: { reference?: string; senderName?: string }) {
    const id = verifyBookingManageToken(token);
    const booking = id ? await this.bookingModel.findById(id) : null;
    if (!booking) throw new NotFoundException('This link is not valid any more.');
    return this.submitProof(booking, paymentId, file, body, 'manage-link');
  }

  private async submitProof(booking: any, paymentId: string, file: any, body: { reference?: string; senderName?: string }, by: string) {
    const payment = this.paymentOf(booking, paymentId);
    const can = canSubmitProof(payment);
    if (!can.ok) throw new ConflictException(can.reason);
    const now = new Date();
    if (payment.kind === 'advance') {
      if (booking.status !== 'pending_payment' || !booking.holdExpiresAt || new Date(booking.holdExpiresAt).getTime() <= now.getTime()) {
        throw new ConflictException('This booking is no longer waiting for an advance.');
      }
    } else if (!['confirmed', 'completed'].includes(booking.status)) {
      throw new ConflictException('This booking is closed.');
    }
    const reference = String(body?.reference ?? '').trim().slice(0, 100);
    if (!file && !reference) throw new BadRequestException('Add a receipt image or a transaction reference');
    let proof: any = null;
    if (file) {
      assertPaymentProofFile(file);
      if (!this.upload) throw new BadRequestException('Uploads are not available right now.');
      const up = await this.upload.uploadPrivateFile(file, `private/booking-proofs/${booking.storeId}`);
      proof = { publicId: up.publicId, fileName: String(file.originalname).slice(0, 120), mimeType: up.mimeType, size: up.fileSize, uploadedAt: now };
    }
    // The conditional move to 'submitted': a double click or a replay cannot submit twice, and a late receipt cannot beat the expiry job.
    const r = await this.bookingModel.updateOne(
      {
        _id: booking._id,
        ...(payment.kind === 'advance' ? { status: 'pending_payment', holdExpiresAt: { $gt: now } } : { status: { $in: ['confirmed', 'completed'] } }),
        payments: { $elemMatch: { _id: payment._id, status: { $in: ['awaiting', 'rejected'] }, submissionCount: payment.submissionCount ?? 0 } },
      },
      {
        $set: {
          'payments.$.status': 'submitted',
          'payments.$.proof': proof ?? payment.proof ?? null,
          'payments.$.reference': reference || null,
          'payments.$.senderName': String(body?.senderName ?? '').trim().slice(0, 100) || null,
          'payments.$.rejectionReason': null,
        },
        $inc: { 'payments.$.submissionCount': 1 },
        $push: { 'payments.$.audit': audit('proof_submitted', by, reference) },
      },
    );
    if (!r.modifiedCount) throw new ConflictException('This booking changed, please reload.');
    const fresh = await this.bookingModel.findById(booking._id).lean();
    this.tellSeller(booking, payment);
    return { success: true, data: publicPayments((fresh as any)?.payments) };
  }

  /** In-app + e-mail alert to the seller: a receipt is waiting. Never throws into the customer's upload. */
  private tellSeller(booking: any, payment: any) {
    void (async () => {
      try {
        const service: any = await this.serviceModel.findById(booking.serviceId).select('name').lean();
        await this.notifications?.notify({
          recipientId: booking.sellerId, recipientRole: 'seller', storeId: String(booking.storeId),
          type: NOTIFICATION_TYPES.BOOKING_PAYMENT_SUBMITTED,
          title: payment.kind === 'advance' ? 'Advance receipt to review' : payment.kind === 'share' ? 'Group member receipt to review' : 'Balance receipt to review',
          body: `${booking.customerName || 'A customer'} sent a receipt for ${service?.name ?? 'an appointment'} on ${new Date(booking.date).toDateString()} at ${booking.startTime}.`,
          data: { bookingId: String(booking._id), storeId: String(booking.storeId) },
        });
      } catch (e: any) { this.logger.warn(`Seller receipt alert failed for booking ${booking._id}: ${e?.message}`); }
    })();
  }

  private sendMail(event: 'booking_advance_rejected' | 'booking_advance_expired' | 'booking_balance_reminder', booking: any, reason?: string, payment?: any) {
    void (async () => {
      try {
        const service: any = await this.serviceModel.findById(booking.serviceId).select('name').lean();
        await this.mailer?.send(event, booking, service, reason, payment ? { amount: payment.amount, dueAt: payment.dueAt, instructions: payment.instructions } : null);
      } catch (e: any) { this.logger.warn(`${event} mail failed for booking ${booking._id}: ${e?.message}`); }
    })();
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SELLER: look at the receipt, approve, reject, or record money that arrived another way
  // ═══════════════════════════════════════════════════════════════════════════

  private async sellerBooking(storeId: string, bookingId: string) {
    const booking = await this.bookingModel.findOne({ _id: bookingId, storeId });
    if (!booking) throw new NotFoundException('Booking not found');
    return booking;
  }

  /** The seller returned the money the customer is owed (cancellation with a refund due): moves it from "owed" to "refunded". */
  async markRefundReturned(storeId: string, bookingId: string, by: string) {
    const r: any = await this.bookingModel.findOneAndUpdate(
      { _id: bookingId, storeId, refundDue: { $gt: 0 } },
      [{ $set: { refundedAmount: { $round: [{ $add: [{ $ifNull: ['$refundedAmount', 0] }, '$refundDue'] }, 2] }, refundDue: 0, refundStatus: 'refunded' } }],
      { new: true, updatePipeline: true } as any,
    );
    if (!r) throw new ConflictException('Nothing is waiting to be refunded for this booking.');
    this.logger.log(`Booking ${bookingId} refund returned by ${by}`);
    return { success: true, message: 'Refund recorded', data: r };
  }

  /** The id of the advance request of a booking that is still waiting for it, else null. */
  async openAdvanceId(storeId: string, bookingId: string): Promise<string | null> {
    const b: any = await this.bookingModel.findOne({ _id: bookingId, storeId, status: 'pending_payment' }).select('payments').lean();
    const p = (b?.payments ?? []).find((x: any) => x.kind === 'advance' && OPEN.includes(x.status));
    return p ? String(p._id) : null;
  }

  /** A short-lived signed link to the customer's receipt. Only the store that owns the booking can ask. */
  async proofUrl(storeId: string, bookingId: string, paymentId: string) {
    const booking = await this.sellerBooking(storeId, bookingId);
    const p: any = this.paymentOf(booking, paymentId);
    if (!p.proof) throw new NotFoundException('No receipt uploaded');
    if (!this.upload) throw new BadRequestException('Uploads are not available right now.');
    const type = String(p.proof.mimeType ?? '').startsWith('image/') ? 'image' : 'raw';
    return { success: true, data: { url: this.upload.generateExpiringPrivateUrl(p.proof.publicId, type, PROOF_URL_SECONDS, { fileName: p.proof.fileName }), expiresInSeconds: PROOF_URL_SECONDS } };
  }

  /**
   * The money arrived. `via` is 'proof' when a receipt was checked, 'seller' when the seller records cash / WhatsApp / a transfer
   * without one. An advance confirms the booking; a balance closes what is owed. Idempotent: a request is claimed once.
   */
  async approve(storeId: string, bookingId: string, paymentId: string, by: string, via: 'proof' | 'seller' = 'proof') {
    const booking = await this.sellerBooking(storeId, bookingId);
    const payment: any = this.paymentOf(booking, paymentId);
    if (!canApprove(payment)) throw new ConflictException('This payment is already settled or closed.');
    const isAdvance = payment.kind === 'advance';
    const now = new Date();

    const claim = await this.bookingModel.updateOne(
      {
        _id: booking._id, storeId,
        ...(isAdvance ? { status: 'pending_payment' } : { status: { $in: ['confirmed', 'completed'] } }),
        payments: { $elemMatch: { _id: payment._id, status: { $in: OPEN } } },
      },
      {
        $set: { 'payments.$.status': 'paid', 'payments.$.paidAt': now, 'payments.$.paidVia': via, 'payments.$.rejectionReason': null },
        $push: { 'payments.$.audit': audit('approved', by, via) },
      },
    );
    if (!claim.modifiedCount) throw new ConflictException(isAdvance ? 'This booking is no longer waiting for an advance.' : 'This payment changed, please reload.');

    // One atomic update moves the totals (and confirms the booking for an advance), whatever else happens at the same time.
    const amount = Number(payment.amount) || 0;
    const set2: any = { balanceDue: { $max: [0, { $round: [{ $subtract: ['$price', '$amountPaid'] }, 2] }] } };
    if (isAdvance) { set2.status = 'confirmed'; set2.holdExpiresAt = null; }
    const updated: any = await this.bookingModel.findOneAndUpdate(
      { _id: booking._id },
      [{ $set: { amountPaid: { $round: [{ $add: ['$amountPaid', amount] }, 2] } } }, { $set: set2 }],
      { new: true, updatePipeline: true } as any,
    );
    if (!updated) throw new NotFoundException('Booking not found');

    // The part still owed after an advance: scheduled when the seller wants it paid before the start.
    if (isAdvance) await this.scheduleBalance(updated, payment).catch((e: any) => this.logger.warn(`Balance schedule failed for booking ${updated._id}: ${e?.message}`));

    await this.bookings.recordDirectBookingSale(updated, amount, isAdvance ? 'paid' : 'balance', false, payment.kind === 'share' ? `${updated._id}:share:${payment._id}` : undefined);
    if (isAdvance) this.announceConfirmed(updated);
    return { success: true, message: isAdvance ? 'Advance received, booking confirmed' : 'Payment received', data: updated };
  }

  /** After an advance: if the service wants the rest paid N days before the start, a balance request is created with its due date. */
  private async scheduleBalance(booking: any, advance: any) {
    if (!(booking.balanceDue > 0)) return;
    if ((booking.payments ?? []).some((p: any) => p.kind === 'balance' && OPEN.includes(p.status))) return;
    const service: any = await this.serviceModel.findById(booking.serviceId).select('balanceDueDaysBefore').lean();
    const days = Number(service?.balanceDueDaysBefore) || 0;
    if (days <= 0) return;
    const startsAt = await this.bookings.instantOf(booking, String(booking.startTime));
    const dueAt = balanceDueInstant(startsAt, days);
    if (!dueAt) return;
    await this.bookingModel.updateOne(
      { _id: booking._id, 'payments.kind': { $ne: 'balance' } },
      {
        $set: { balanceDueAt: dueAt },
        $push: { payments: buildPaymentRequest({ kind: 'balance', amount: booking.balanceDue, dueAt, instructions: advance.instructions ?? [], by: 'system' }) },
      },
    );
  }

  private announceConfirmed(booking: any) {
    void (async () => {
      try {
        const service: any = await this.serviceModel.findById(booking.serviceId).select('name').lean();
        void this.notifications?.notify({
          recipientId: booking.buyerId, recipientRole: 'user', type: NOTIFICATION_TYPES.BOOKING_CONFIRMED,
          title: 'Booking confirmed',
          body: `Your advance for "${service?.name ?? 'your booking'}" on ${new Date(booking.date).toDateString()} at ${booking.startTime} was received. The booking is confirmed.`,
          data: { bookingId: String(booking._id) },
        })?.catch?.(() => {});
        void this.mailer?.send('booking_confirmed', booking, service);
      } catch (e: any) { this.logger.warn(`Confirmation notice failed for booking ${booking._id}: ${e?.message}`); }
    })();
  }

  /** The receipt does not match. The customer may send another one until the seats are released. */
  async reject(storeId: string, bookingId: string, paymentId: string, reason: string, by: string) {
    const text = String(reason ?? '').trim().slice(0, 300);
    if (text.length < 3) throw new BadRequestException('Tell the customer why the receipt was not accepted.');
    const booking = await this.sellerBooking(storeId, bookingId);
    const payment: any = this.paymentOf(booking, paymentId);
    if (!canReject(payment)) throw new ConflictException('Only a receipt that was sent can be rejected.');
    const r = await this.bookingModel.updateOne(
      { _id: booking._id, storeId, payments: { $elemMatch: { _id: payment._id, status: 'submitted' } } },
      { $set: { 'payments.$.status': 'rejected', 'payments.$.rejectionReason': text }, $push: { 'payments.$.audit': audit('rejected', by, text) } },
    );
    if (!r.modifiedCount) throw new ConflictException('This payment changed, please reload.');
    const fresh = await this.bookingModel.findById(booking._id).lean();
    this.sendMail('booking_advance_rejected', booking, text);
    return { success: true, message: 'Receipt rejected', data: fresh };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // JOB: release seats whose advance never arrived
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Bookings still waiting for their advance after the hold ran out are cancelled and their seats go back (the waitlist hears about
   * it). A booking whose receipt is waiting for the seller is NEVER touched: the seller must decide. Each booking is claimed with a
   * conditional update first, so a seller approving at the same moment wins and nothing is cancelled twice.
   */
  async expireHolds(now: Date = new Date(), limit = 200): Promise<{ expired: number }> {
    const due: any[] = await this.bookingModel
      .find({ status: 'pending_payment', holdExpiresAt: { $lt: now }, 'payments.kind': 'advance' })
      .select('_id')
      .limit(limit)
      .lean();
    let expired = 0;
    for (const row of due) {
      // eslint-disable-next-line no-await-in-loop
      const claim = await this.bookingModel.updateOne(
        { _id: row._id, status: 'pending_payment', holdExpiresAt: { $lt: now }, payments: { $not: { $elemMatch: { status: 'submitted' } } } },
        { $set: { status: 'cancelled_by_seller', cancellationReason: 'Advance not received in time', holdExpiresAt: null } },
      );
      if (!claim.modifiedCount) continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        const booking = await this.bookingModel.findById(row._id);
        // eslint-disable-next-line no-await-in-loop
        if (booking) await this.bookings.releaseBookingSlot(booking, 'cancelled_by_seller', 'Advance not received in time');
        if (booking) this.sendMail('booking_advance_expired', booking);
        expired += 1;
      } catch (e: any) {
        this.logger.warn(`Hold release failed for booking ${row._id}: ${e?.message}`);
      }
    }
    return { expired };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // JOB: balance reminders to customers, nudges to the seller
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Balance requests with a due date: a first reminder inside 3 days, a final one on the due day (each stamped once, claimed with a
   * conditional update so two runs never send twice). Bookings that are cancelled or already paid are never touched.
   */
  async sendBalanceReminders(now: Date = new Date(), limit = 300): Promise<{ sent: number }> {
    const horizon = new Date(now.getTime() + 3 * 86_400_000);
    const rows: any[] = await this.bookingModel
      .find({ status: { $in: ['confirmed'] }, payments: { $elemMatch: { kind: 'balance', status: { $in: ['awaiting', 'rejected'] }, dueAt: { $lte: horizon } } } })
      .limit(limit)
      .lean();
    let sent = 0;
    for (const b of rows) {
      for (const p of b.payments ?? []) {
        if (p.kind !== 'balance') continue;
        const which = balanceReminderDue({ status: p.status, dueAt: p.dueAt ? new Date(p.dueAt) : null, remindedAt: p.remindedAt, finalRemindedAt: p.finalRemindedAt }, now);
        if (!which) continue;
        const stamp = which === 'first' ? 'payments.$.remindedAt' : 'payments.$.finalRemindedAt';
        // eslint-disable-next-line no-await-in-loop
        const claim = await this.bookingModel.updateOne(
          { _id: b._id, payments: { $elemMatch: { _id: p._id, status: { $in: ['awaiting', 'rejected'] }, [which === 'first' ? 'remindedAt' : 'finalRemindedAt']: null } } },
          { $set: { [stamp]: now } },
        );
        if (!claim.modifiedCount) continue;
        this.sendMail('booking_balance_reminder', b, undefined, p);
        sent += 1;
      }
    }
    return { sent };
  }

  /** A receipt that sat unreviewed for 12 hours: one more nudge to the seller (and again 12 hours later, not more often). */
  async nudgeSellersAboutReceipts(now: Date = new Date(), limit = 200): Promise<{ nudged: number }> {
    const cutoff = new Date(now.getTime() - 12 * 3_600_000);
    const rows: any[] = await this.bookingModel
      .find({ payments: { $elemMatch: { status: 'submitted', $or: [{ sellerRemindedAt: null }, { sellerRemindedAt: { $lt: cutoff } }] } } })
      .limit(limit)
      .lean();
    let nudged = 0;
    for (const b of rows) {
      for (const p of b.payments ?? []) {
        if (p.status !== 'submitted') continue;
        const lastAudit = (p.audit ?? []).filter((a: any) => a.action === 'proof_submitted').pop();
        const since = new Date(p.sellerRemindedAt ?? lastAudit?.at ?? 0);
        if (since.getTime() > cutoff.getTime()) continue;
        // eslint-disable-next-line no-await-in-loop
        const claim = await this.bookingModel.updateOne(
          { _id: b._id, payments: { $elemMatch: { _id: p._id, status: 'submitted', $or: [{ sellerRemindedAt: null }, { sellerRemindedAt: { $lt: cutoff } }] } } },
          { $set: { 'payments.$.sellerRemindedAt': now } },
        );
        if (!claim.modifiedCount) continue;
        this.tellSeller(b, p);
        nudged += 1;
      }
    }
    return { nudged };
  }
}
