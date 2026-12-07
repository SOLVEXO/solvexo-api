/* eslint-disable prettier/prettier */
import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database/databaseservice';
import { NotificationsService } from '../notifications/notifications.service';
import { storePublicUrl } from '../newsletter/marketing-email.util';
import type { CustomerEmailEvent } from '../notifications/customer-email-events';
import { signBookingManageToken } from '../common/booking-manage-token.util';

const LOCATION_LABEL: Record<string, string> = { in_person: 'At the store', virtual: 'Online (video call)', customer_address: 'At your address' };

/**
 * Appointment emails (confirmed / reminder). Same rules as every customer mail: per-store switch, the store's own sender
 * and text, fire-and-forget (a mail problem never fails a booking), guests use the address they gave (contactEmail).
 */
@Injectable()
export class BookingMailerService {
  private readonly logger = new Logger(BookingMailerService.name);
  constructor(private readonly db: DatabaseService, private readonly notifications: NotificationsService) {}

  async send(event: Extract<CustomerEmailEvent, 'booking_confirmed' | 'booking_reminder'>, booking: any, service: { name?: string } | null): Promise<void> {
    try {
      const { storeModel, userModel } = this.db.repositories as any;
      const [store, user] = await Promise.all([
        storeModel.findOne({ _id: booking.storeId }).select('slug customDomain customDomainStatus name inPersonAddress').lean(),
        userModel.findOne({ _id: booking.buyerId }).select('name email contactEmail').lean(),
      ]);
      const to = String(user?.contactEmail || user?.email || '');
      if (!store || !to.includes('@') || to.endsWith('.invalid')) return; // guests with a synthetic login email have no real address
      const base = storePublicUrl(store) ?? '';
      const date = new Date(booking.date);
      const where = [LOCATION_LABEL[booking.locationType] ?? '', booking.locationType === 'customer_address' ? [booking.serviceAddress?.addressLine1, booking.serviceAddress?.city].filter(Boolean).join(', ') : ''].filter(Boolean).join(' — ');
      const note = booking.meetingLink ? `Video link: ${booking.meetingLink}\n` : '';
      await this.notifications.sendCustomerEmail({
        to, storeId: String(booking.storeId), event,
        vars: {
          customerName: user?.name ?? '',
          serviceName: service?.name ?? 'Appointment',
          bookingDate: date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }),
          bookingTime: booking.startTime,
          bookingLocation: where,
          bookingNote: note,
          bookingUrl: `${base}/book?manage=${signBookingManageToken(String(booking._id))}`,
        },
        cta: base ? { label: 'Manage my appointment', url: `${base}/book?manage=${signBookingManageToken(String(booking._id))}` } : null,
      } as any);
    } catch (e: any) {
      this.logger.warn(`${event} email failed: ${e?.message}`);
    }
  }
}
