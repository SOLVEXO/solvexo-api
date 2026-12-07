/* eslint-disable prettier/prettier */
import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database/databaseservice';
import { BookingMailerService } from './booking-mailer.service';

const MIN_AGE_MS = 24 * 3_600_000;     // wait a day after the appointment
const MAX_AGE_MS = 7 * 24 * 3_600_000; // never mail about something older than a week
const BATCH = 200;

/**
 * The optional "thank you + book again" mail. It only goes out when the store switched the email on (the mail engine checks that
 * per store); each completed booking is looked at once, so switching it on later never mails old appointments.
 */
@Injectable()
export class BookingFollowUpService {
  private readonly logger = new Logger(BookingFollowUpService.name);
  constructor(private readonly db: DatabaseService, private readonly mailer: BookingMailerService) {}

  private get bookingModel() { return this.db.repositories.bookingModel; }
  private get serviceModel() { return this.db.repositories.bookableServiceModel; }

  async sendFollowUps(now = new Date()): Promise<{ sent: number }> {
    const rows: any[] = await this.bookingModel
      .find({ status: 'completed', followUpSentAt: null, date: { $gte: new Date(now.getTime() - MAX_AGE_MS), $lte: new Date(now.getTime() - MIN_AGE_MS) } })
      .sort({ date: 1 }).limit(BATCH).lean();
    let sent = 0;
    for (const b of rows) {
      // Claim first: two server copies can never mail the same booking twice.
      // eslint-disable-next-line no-await-in-loop
      const claim: any = await this.bookingModel.updateOne({ _id: b._id, followUpSentAt: null }, { $set: { followUpSentAt: now } });
      if ((claim.modifiedCount ?? claim.nModified ?? 0) === 0) continue;
      // eslint-disable-next-line no-await-in-loop
      const service: any = await this.serviceModel.findById(b.serviceId).select('name').lean();
      // eslint-disable-next-line no-await-in-loop
      await this.mailer.send('booking_followup', b, service);
      sent++;
    }
    if (rows.length) this.logger.log(`Booking follow-ups looked at: ${rows.length}`);
    return { sent };
  }
}
