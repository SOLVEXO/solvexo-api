/* eslint-disable prettier/prettier */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { BookingGoogleCalendarService } from './booking-google-calendar.service';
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
  constructor(private readonly db: DatabaseService, private readonly notifications: NotificationsService, @Optional() private readonly calendar?: BookingGoogleCalendarService) {}

  /** Keeps the seller's Google Calendar in step with a booking that sends no customer mail (a walk-in without an e-mail). Never throws. */
  async syncCalendar(booking: any, service: { name?: string } | null): Promise<void> {
    await this.calendar?.syncBooking(booking, service);
  }

  async send(event: Extract<CustomerEmailEvent, 'booking_confirmed' | 'booking_reminder' | 'booking_waitlist_open' | 'booking_followup' | 'booking_cancelled'>, booking: any, service: { name?: string } | null, reason?: string): Promise<void> {
    try {
      if (this.calendar) {
        if (event === 'booking_cancelled') await this.calendar.removeBooking(booking);
        else if (event === 'booking_confirmed') await this.calendar.syncBooking(booking, service);
      }
      const { storeModel, userModel } = this.db.repositories as any;
      const [store, user] = await Promise.all([
        storeModel.findOne({ _id: booking.storeId }).select('slug customDomain customDomainStatus name inPersonAddress').lean(),
        String(booking.buyerId).startsWith('walkin:') || !/^[a-f0-9]{24}$/i.test(String(booking.buyerId)) ? null : userModel.findOne({ _id: booking.buyerId }).select('name email contactEmail').lean(),
      ]);
      // A client the seller entered by hand (no account) has the e-mail on the booking itself.
      const to = String(booking.customerEmail || user?.contactEmail || user?.email || '');
      if (!store || !to.includes('@') || to.endsWith('.invalid')) return; // guests with a synthetic login email have no real address
      const base = storePublicUrl(store) ?? '';
      const date = new Date(booking.date);
      const where = [LOCATION_LABEL[booking.locationType] ?? '', booking.locationType === 'customer_address' ? [booking.serviceAddress?.addressLine1, booking.serviceAddress?.city].filter(Boolean).join(', ') : ''].filter(Boolean).join(' — ');
      const note = event === 'booking_cancelled'
        ? (reason ? `Reason: ${String(reason).slice(0, 300)}\n` : '')
        : booking.meetingLink ? `Video link: ${booking.meetingLink}\n` : '';
      await this.notifications.sendCustomerEmail({
        to, storeId: String(booking.storeId), event,
        vars: {
          customerName: booking.customerName || user?.name || '',
          storeName: store.name ?? '',
          serviceName: service?.name ?? 'Appointment',
          bookingDate: date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }),
          bookingTime: booking.startTime,
          bookingLocation: where,
          bookingNote: note,
          bookingUrl: event === 'booking_followup' || event === 'booking_cancelled' ? `${base}/book?service=${booking.serviceId}` : event === 'booking_waitlist_open' ? `${base}/book` : `${base}/book?manage=${signBookingManageToken(String(booking._id))}`,
        },
        cta: base ? (event === 'booking_cancelled' ? { label: 'Book another time', url: `${base}/book?service=${booking.serviceId}` } : event === 'booking_followup' ? { label: 'Book again', url: `${base}/book?service=${booking.serviceId}` } : event === 'booking_waitlist_open' ? { label: 'Book a time', url: `${base}/book` } : { label: 'Manage my appointment', url: `${base}/book?manage=${signBookingManageToken(String(booking._id))}` }) : null,
      } as any);
    } catch (e: any) {
      this.logger.warn(`${event} email failed: ${e?.message}`);
    }
  }
}
