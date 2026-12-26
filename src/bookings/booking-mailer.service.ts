/* eslint-disable prettier/prettier */
import { resolveStoreTimeZone } from '../common/store-timezone.util';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { BookingGoogleCalendarService } from './booking-google-calendar.service';
import { DatabaseService } from '../database/databaseservice';
import { NotificationsService } from '../notifications/notifications.service';
import { storePublicUrl } from '../newsletter/marketing-email.util';
import type { CustomerEmailEvent } from '../notifications/customer-email-events';
import { signBookingManageToken } from '../common/booking-manage-token.util';
import { MerchantWebhooksService } from '../merchant-api/merchant-webhooks.service';

const LOCATION_LABEL: Record<string, string> = { in_person: 'At the store', virtual: 'Online (video call)', customer_address: 'At your address' };

/**
 * Appointment emails (confirmed / reminder). Same rules as every customer mail: per-store switch, the store's own sender
 * and text, fire-and-forget (a mail problem never fails a booking), guests use the address they gave (contactEmail).
 */
@Injectable()
export class BookingMailerService {
  private readonly logger = new Logger(BookingMailerService.name);
  constructor(private readonly db: DatabaseService, private readonly notifications: NotificationsService, @Optional() private readonly calendar?: BookingGoogleCalendarService, @Optional() private readonly webhooks?: MerchantWebhooksService) {}

  /** The seller's own systems (Zapier, Make, a CRM) hear about a confirmed or cancelled booking through the store's webhooks. Never throws. */
  private tellWebhooks(event: string, booking: any, service: { name?: string } | null, reason?: string) {
    if (!this.webhooks || (event !== 'booking_confirmed' && event !== 'booking_cancelled')) return;
    const name = event === 'booking_confirmed' ? 'booking.confirmed' : 'booking.cancelled';
    void this.webhooks.emit(String(booking.storeId), name as any, {
      booking_id: String(booking._id), service_id: String(booking.serviceId), service_name: service?.name ?? '', date: new Date(booking.date).toISOString().slice(0, 10), start_time: booking.startTime, end_time: booking.endTime,
      status: booking.status, location: booking.locationType, price: booking.price, currency: booking.currency, customer_name: booking.customerName ?? '', customer_email: booking.customerEmail ?? '', customer_phone: booking.customerPhone ?? '',
      ...(name === 'booking.cancelled' ? { reason: String(reason ?? '').slice(0, 300) } : {}),
    }, name + ':' + String(booking._id) + ':' + String(booking.status)).catch(() => undefined);
  }

  /** Keeps the seller's Google Calendar in step with a booking that sends no customer mail (a walk-in without an e-mail). Never throws. */
  async syncCalendar(booking: any, service: { name?: string } | null): Promise<void> {
    await this.calendar?.syncBooking(booking, service);
  }

  async send(event: Extract<CustomerEmailEvent, 'booking_confirmed' | 'booking_reminder' | 'booking_waitlist_open' | 'booking_followup' | 'booking_cancelled' | 'booking_advance_requested' | 'booking_advance_rejected' | 'booking_advance_expired' | 'booking_balance_reminder' | 'booking_run_confirmed'>, booking: any, service: { name?: string } | null, reason?: string, payment?: { amount: number; dueAt?: Date | null; instructions?: { label: string; details: string }[] } | null): Promise<void> {
    this.tellWebhooks(event, booking, service, reason);
    try {
      if (this.calendar) {
        if (event === 'booking_cancelled') await this.calendar.removeBooking(booking);
        else if (event === 'booking_confirmed') await this.calendar.syncBooking(booking, service);
      }
      const { storeModel, userModel } = this.db.repositories as any;
      const [store, user] = await Promise.all([
        storeModel.findOne({ _id: booking.storeId }).select('slug customDomain customDomainStatus name inPersonAddress baseCurrency timezone country').lean(),
        String(booking.buyerId).startsWith('walkin:') || !/^[a-f0-9]{24}$/i.test(String(booking.buyerId)) ? null : userModel.findOne({ _id: booking.buyerId }).select('name email contactEmail').lean(),
      ]);
      // A client the seller entered by hand (no account) has the e-mail on the booking itself.
      const to = String(booking.customerEmail || user?.contactEmail || user?.email || '');
      if (!store || !to.includes('@') || to.endsWith('.invalid')) return; // guests with a synthetic login email have no real address
      const base = storePublicUrl(store) ?? '';
      const date = new Date(booking.date);
      const where = [LOCATION_LABEL[booking.locationType] ?? '', booking.locationType === 'customer_address' ? [booking.serviceAddress?.addressLine1, booking.serviceAddress?.city].filter(Boolean).join(', ') : ''].filter(Boolean).join(' — ');
      const manageUrl = `${base}/book?manage=${signBookingManageToken(String(booking._id))}`;
      const payVars: Record<string, string> = payment ? {
        paymentAmount: `${store.baseCurrency ?? ''} ${Number(payment.amount).toLocaleString('en-US', { maximumFractionDigits: 2 })}`.trim(),
        paymentDeadline: payment.dueAt ? new Date(payment.dueAt).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: resolveStoreTimeZone(store) }) : '',
        paymentInstructions: (payment.instructions ?? []).map((i) => `${i.label}\n${i.details}`).join('\n\n') || 'Contact the store for payment details.',
      } : {};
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
          rejectionReason: event === 'booking_advance_rejected' ? String(reason ?? '').slice(0, 300) : '',
          ...payVars,
          bookingUrl: ['booking_advance_requested', 'booking_advance_rejected', 'booking_balance_reminder'].includes(event) ? manageUrl : event === 'booking_advance_expired' ? `${base}/book?service=${booking.serviceId}` : event === 'booking_followup' || event === 'booking_cancelled' ? `${base}/book?service=${booking.serviceId}` : event === 'booking_waitlist_open' ? `${base}/book` : `${base}/book?manage=${signBookingManageToken(String(booking._id))}`,
        },
        cta: base ? (['booking_advance_requested', 'booking_advance_rejected', 'booking_balance_reminder'].includes(event) ? { label: 'Upload my receipt', url: manageUrl } : event === 'booking_advance_expired' ? { label: 'Book again', url: `${base}/book?service=${booking.serviceId}` } : event === 'booking_cancelled' ? { label: 'Book another time', url: `${base}/book?service=${booking.serviceId}` } : event === 'booking_followup' ? { label: 'Book again', url: `${base}/book?service=${booking.serviceId}` } : event === 'booking_waitlist_open' ? { label: 'Book a time', url: `${base}/book` } : { label: 'Manage my appointment', url: `${base}/book?manage=${signBookingManageToken(String(booking._id))}` }) : null,
      } as any);
    } catch (e: any) {
      this.logger.warn(`${event} email failed: ${e?.message}`);
    }
  }
}
