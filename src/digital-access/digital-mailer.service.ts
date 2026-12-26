import { formatStoreDate, loadStoreClock } from '../common/store-timezone.util';
import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database/databaseservice';
import { NotificationsService } from '../notifications/notifications.service';
import { storePublicUrl } from '../newsletter/marketing-email.util';
import type { CustomerEmailEvent } from '../notifications/customer-email-events';

/**
 * Customer emails of the digital module. Every send goes through the store's own notification
 * settings (per-store on/off switch, text, sender), is fire-and-forget and never throws into the
 * caller: a mail problem must not fail a purchase, a renewal run or a file upload.
 */
@Injectable()
export class DigitalMailerService {
  private readonly logger = new Logger(DigitalMailerService.name);

  constructor(private readonly db: DatabaseService, private readonly notifications: NotificationsService) {}

  private async resolve(storeId: string, customerId: string) {
    const { storeModel, userModel } = this.db.repositories as any;
    const [store, user] = await Promise.all([
      storeModel.findOne({ _id: storeId }).select('slug customDomain customDomainStatus name').lean(),
      userModel.findOne({ _id: customerId }).select('name email contactEmail isGuest').lean(),
    ]);
    const to = String(user?.contactEmail || user?.email || '');
    if (!store || !to.includes('@') || to.endsWith('.invalid')) return null; // guests with a synthetic login email have no real address
    return { to, name: user?.name ?? null, base: storePublicUrl(store) ?? '' };
  }

  private async send(event: CustomerEmailEvent, storeId: string, customerId: string, vars: Record<string, any>, path: string) {
    try {
      const r = await this.resolve(storeId, customerId);
      if (!r) return;
      const url = `${r.base}${path}`;
      await this.notifications.sendCustomerEmail({
        to: r.to, storeId, event,
        vars: { customerName: r.name, libraryUrl: url, membershipUrl: url, licensesUrl: url, ...vars },
        cta: r.base ? { label: path === '/library' || path.startsWith('/library?') ? 'Open my library' : path === '/licenses' ? 'View my license keys' : 'Manage membership', url } : null,
      });
    } catch (e: any) {
      this.logger.warn(`${event} email failed: ${e?.message}`);
    }
  }

  /** Guest recovery: the one-time link goes only to the address stored on the order's customer. */
  accessLink(storeId: string, customerId: string, token: string) {
    return this.send('digital_access_link', storeId, customerId, {}, `/library?recovery=${encodeURIComponent(token)}`);
  }

  purchaseDelivered(storeId: string, customerId: string, productName: string) {
    return this.send('digital_purchase_delivered', storeId, customerId, { productName }, '/library');
  }

  /** The key is shown in the mail itself (the buyer paid for it) and stays in the buyer's /licenses page. */
  licenseKeyIssued(storeId: string, customerId: string, productName: string, licenseKey: string, activationLimit: number) {
    return this.send('license_key_issued', storeId, customerId, { productName, licenseKey, activationLimit: String(Math.max(1, activationLimit)) }, '/licenses');
  }

  /** Tickets bought: the PDF is attached and the page /tickets shows them too. Returns what happened so the caller can retry only a real failure
   *  ('skipped' = the buyer has no real e-mail address, a retry would never help). */
  async ticketsIssued(storeId: string, customerId: string, v: { productName: string; count: number; when: string; venue: string | null; pdf: Buffer }): Promise<'sent' | 'disabled' | 'failed' | 'skipped'> {
    try {
      const r = await this.resolve(storeId, customerId);
      if (!r) return 'skipped';
      const url = `${r.base}/tickets`;
      return await this.notifications.sendCustomerEmail({
        to: r.to, storeId, event: 'ticket_issued',
        vars: {
          customerName: r.name, productName: v.productName, ticketCount: v.count === 1 ? '1 ticket' : `${v.count} tickets`,
          eventDate: v.when ? `Date: ${v.when}` : '', venue: v.venue ? `Venue: ${v.venue}` : '', ticketsUrl: url,
        },
        cta: r.base ? { label: 'View my tickets', url } : null,
        attachments: [{ filename: 'tickets.pdf', content: v.pdf, contentType: 'application/pdf' }],
      });
    } catch (e: any) {
      this.logger.warn(`ticket_issued email failed: ${e?.message}`);
      return 'failed';
    }
  }

  fileUpdated(storeId: string, customerId: string, v: { productName: string; fileName: string; version: string; changelog: string | null }) {
    return this.send('digital_file_updated', storeId, customerId, { productName: v.productName, fileName: v.fileName, versionLabel: v.version, changelog: v.changelog ? `What is new: ${v.changelog}` : '' }, '/library');
  }

  async membership(event: Extract<CustomerEmailEvent, `membership_${string}`>, storeId: string, customerId: string, planName: string, renewalDate?: Date | null, extra: Record<string, any> = {}) {
    const when = renewalDate ? formatStoreDate(renewalDate, await loadStoreClock((this.db.repositories as any).storeModel, storeId)) : '';
    return this.send(event, storeId, customerId, { planName, renewalDate: when, ...extra }, '/memberships');
  }
}
