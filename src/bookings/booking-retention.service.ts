/* eslint-disable prettier/prettier */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { BookingSettings, BookingSettingsDocument } from './schemas/booking-settings.schema';
import { DEFAULT_SENSITIVE_RETENTION_DAYS, eraseSensitive, sensitiveDue } from './utils/sensitive-data.util';

/** Deletes private answers (CNIC / passport numbers) once the booking is over and the store's retention period has passed. */
@Injectable()
export class BookingRetentionService {
  private readonly logger = new Logger(BookingRetentionService.name);

  constructor(
    private readonly db: DatabaseService,
    @Optional() @InjectModel(BookingSettings.name) private readonly settingsModel?: Model<BookingSettingsDocument>,
  ) {}

  private get bookingModel() { return this.db.repositories.bookingModel; }

  async eraseDue(now: Date = new Date(), limit = 300): Promise<{ erased: number }> {
    // Nothing can be due before the booking day has passed, so the scan starts one day back.
    const rows: any[] = await this.bookingModel
      .find({ hasSensitive: true, sensitiveErasedAt: null, date: { $lte: new Date(now.getTime() - 86_400_000) } })
      .limit(limit).select('storeId date endDate answers people').lean();
    if (!rows.length) return { erased: 0 };
    const storeIds = [...new Set(rows.map((b) => String(b.storeId)))];
    const settings: any[] = this.settingsModel ? await this.settingsModel.find({ storeId: { $in: storeIds } }).select('storeId sensitiveRetentionDays').lean() : [];
    const days = new Map(settings.map((s) => [String(s.storeId), s.sensitiveRetentionDays ?? DEFAULT_SENSITIVE_RETENTION_DAYS]));
    let erased = 0;
    for (const b of rows) {
      const endsAt = new Date(b.endDate ?? b.date);
      if (!sensitiveDue(endsAt, days.get(String(b.storeId)) ?? DEFAULT_SENSITIVE_RETENTION_DAYS, now)) continue;
      const clean = eraseSensitive(b);
      // The claim keeps two overlapping runs from both writing.
      const r = await this.bookingModel.updateOne({ _id: b._id, sensitiveErasedAt: null }, { $set: { answers: clean.answers, people: clean.people, sensitiveErasedAt: now, hasSensitive: false } });
      if (r.modifiedCount) erased += 1;
    }
    if (erased) this.logger.log(`Erased private answers of ${erased} finished booking(s)`);
    return { erased };
  }
}
