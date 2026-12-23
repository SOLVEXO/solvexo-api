/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { UploadService } from '../upload/upload.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { verifyBookingManageToken } from '../common/booking-manage-token.util';
import { assertPaymentProofFile } from '../common/payment-proof-file.util';
import { JOB_PHOTO_KINDS, JOB_STATUSES, MAX_JOB_PHOTOS, canMoveJob } from './utils/field-service.util';

const URL_SECONDS = 300;
const STATUS_TEXT: Record<string, string> = {
  on_the_way: 'is on the way', arrived: 'has arrived', in_progress: 'has started the work', done: 'has finished the work',
};

/**
 * The job itself, for visits to a customer's address: on the way, arrived, working, done. The technician sets the step and adds
 * before / after photos; the customer follows it from the same link as the booking and signs off at the end.
 */
@Injectable()
export class BookingJobsService {
  private readonly logger = new Logger(BookingJobsService.name);

  constructor(
    private readonly db: DatabaseService,
    @Optional() private readonly upload?: UploadService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private get bookingModel() { return this.db.repositories.bookingModel; }

  /** The caller must own this store (a seller of another store could otherwise move any job by guessing ids). */
  assertOwner(sellerId: string, storeId: string) { return verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId); }

  private async sellerBooking(storeId: string, id: string) {
    const b = await this.bookingModel.findOne({ _id: id, storeId });
    if (!b) throw new NotFoundException('Booking not found');
    return b;
  }

  async setStatus(storeId: string, id: string, status: string, by: string) {
    if (!(JOB_STATUSES as readonly string[]).includes(status) || status === 'scheduled') throw new BadRequestException('Pick a step: on the way, arrived, in progress or done.');
    const booking: any = await this.sellerBooking(storeId, id);
    if (booking.status !== 'confirmed' && booking.status !== 'completed') throw new ConflictException('Only a confirmed booking has a job.');
    if (!canMoveJob(booking.jobStatus, status)) throw new ConflictException('A job only moves forward.');
    const before = JOB_STATUSES.slice(0, JOB_STATUSES.indexOf(status as any));
    const now = new Date();
    // The conditional filter keeps two phones from moving the same job at once, or going back after another one moved on.
    const r = await this.bookingModel.updateOne(
      { _id: id, storeId, $or: [{ jobStatus: { $in: before } }, { jobStatus: null }, { jobStatus: { $exists: false } }] },
      { $set: { jobStatus: status }, $push: { jobLog: { status, at: now, by } } },
    );
    if (!r.modifiedCount) throw new ConflictException('This job just moved on. Please reload.');
    this.tell(booking, status);
    return { success: true, data: { jobStatus: status } };
  }

  /** In-app note to a customer with an account. A guest follows the job from the booking link instead. Never throws. */
  private tell(booking: any, status: string) {
    if (!STATUS_TEXT[status] || !/^[a-f0-9]{24}$/i.test(String(booking.buyerId))) return;
    void this.notifications?.notify({
      recipientId: String(booking.buyerId), recipientRole: 'user', storeId: String(booking.storeId), type: NOTIFICATION_TYPES.BOOKING_CHANGED,
      title: 'Your appointment', body: `Your technician ${STATUS_TEXT[status]}.`, data: { bookingId: String(booking._id), storeId: String(booking.storeId) },
    } as any)?.catch?.((e: any) => this.logger.warn(`Job note failed for ${booking._id}: ${e?.message}`));
  }

  async addPhoto(storeId: string, id: string, file: any, kind: string, by: string) {
    if (!(JOB_PHOTO_KINDS as readonly string[]).includes(kind)) kind = 'other';
    assertPaymentProofFile(file);
    if (!String(file.mimetype).startsWith('image/')) throw new BadRequestException('Add a photo (JPG, PNG or WebP).');
    if (!this.upload) throw new BadRequestException('Uploads are not available right now.');
    await this.sellerBooking(storeId, id);
    const up = await this.upload.uploadPrivateFile(file, `private/job-photos/${storeId}`);
    const photo = { id: randomBytes(6).toString('hex'), publicId: up.publicId, kind, at: new Date(), by };
    // At most 12 photos: the filter fails when a 13th would be added.
    const r = await this.bookingModel.updateOne({ _id: id, storeId, [`jobPhotos.${MAX_JOB_PHOTOS - 1}`]: { $exists: false } }, { $push: { jobPhotos: photo } });
    if (!r.modifiedCount) {
      await this.upload.deletePrivateFile(up.publicId, 'image').catch(() => undefined);
      throw new ConflictException(`A job can have at most ${MAX_JOB_PHOTOS} photos.`);
    }
    return { success: true, data: { id: photo.id, kind } };
  }

  async removePhoto(storeId: string, id: string, photoId: string) {
    const booking: any = await this.sellerBooking(storeId, id);
    const p = (booking.jobPhotos ?? []).find((x: any) => x.id === photoId);
    if (!p) throw new NotFoundException('Photo not found');
    await this.bookingModel.updateOne({ _id: id, storeId }, { $pull: { jobPhotos: { id: photoId } } });
    await this.upload?.deletePrivateFile(p.publicId, 'image').catch(() => undefined);
    return { success: true };
  }

  private signed(p: any) { return { id: p.id, kind: p.kind, at: p.at, url: this.upload ? this.upload.generateExpiringPrivateUrl(p.publicId, 'image', URL_SECONDS, { inline: true }) : null }; }

  /** Everything the store sees about the job, photos as short-lived signed links. */
  async sellerView(storeId: string, id: string) {
    const b: any = await this.sellerBooking(storeId, id);
    return { success: true, data: { jobStatus: b.jobStatus ?? 'scheduled', jobLog: b.jobLog ?? [], signOff: b.signOff ?? null, photos: (b.jobPhotos ?? []).map((p: any) => this.signed(p)), expiresInSeconds: URL_SECONDS } };
  }

  /** What the customer sees from the booking link: the step, the times, and the before / after photos (never "other" ones). */
  async customerView(token: string) {
    const bookingId = verifyBookingManageToken(token);
    const b: any = bookingId ? await this.bookingModel.findById(bookingId) : null;
    if (!b) throw new NotFoundException('This link is not valid any more.');
    return {
      success: true,
      data: {
        jobStatus: b.jobStatus ?? 'scheduled', steps: (b.jobLog ?? []).map((l: any) => ({ status: l.status, at: l.at })), signOff: b.signOff ? { name: b.signOff.name, at: b.signOff.at } : null,
        photos: (b.jobPhotos ?? []).filter((p: any) => p.kind !== 'other').map((p: any) => this.signed(p)),
        canSignOff: b.jobStatus === 'done' && !b.signOff,
      },
    };
  }

  /** The customer confirms the work is done by typing their name (once). */
  async signOff(token: string, name: string) {
    const clean = String(name ?? '').trim().slice(0, 100);
    if (clean.length < 2) throw new BadRequestException('Type your full name to confirm.');
    const bookingId = verifyBookingManageToken(token);
    if (!bookingId) throw new NotFoundException('This link is not valid any more.');
    const r = await this.bookingModel.updateOne({ _id: bookingId, jobStatus: 'done', signOff: null }, { $set: { signOff: { name: clean, at: new Date() } } });
    if (!r.modifiedCount) throw new ConflictException('This job is not finished yet, or it was already confirmed.');
    return { success: true };
  }
}
