/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { RedisService } from '../redis/redis.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SmsGatewayService } from '../messaging-channels/sms-gateway.service';
import { MessagingConsentService } from '../messaging-channels/messaging-consent.service';
import { contactKey } from '../messaging-channels/messaging-rules.util';
import { resolveWhatsAppEventSettings } from '../integrations/whatsapp-events';
import { storefrontOrigin } from '../common/storefront-origin.util';
import { API_PUBLIC_ORIGIN } from '../common/api-origin';
import { verifyStoreOwnershipStrict } from '../common/store-ownership.util';
import { StoreReviewSettings, StoreReviewSettingsDocument } from './schema/store-review-settings.schema';
import { ReviewRequest, ReviewRequestDocument, RequestSource } from './schema/review-request.schema';
import { AutoReviewSettings, resolveAutoReview, validateAutoReviewPatch } from './review-auto.util';
import { resolveReviewForm } from './store-review-settings.util';
import { signReviewOrderToken, signReviewStopToken, verifyReviewStopToken } from './review-link-token.util';

const DAY = 24 * 3600 * 1000;
/** How far back a collection run looks. */
const LOOKBACK_DAYS = 30;
/** A request this long overdue (the switch was off, the mail kept failing) is dropped instead of surprising someone. */
const STALE_DAYS = 14;
const PAGE = 200;
const MAX_ATTEMPTS = 3;
const REVIEW_SLUG = 'review';

const DELIVERED = ['delivered', 'completed'];
const DEAD_ORDER = ['cancelled', 'refunded'];
const OPEN_RETURN = ['requested', 'approved', 'received', 'refunded', 'exchanged'];

const isId = (v: unknown) => /^[a-f0-9]{24}$/i.test(String(v ?? ''));
const addDays = (d: Date | string | number, n: number) => new Date(new Date(d).getTime() + n * DAY);

interface Target {
  name: string;
  email: string | null;
  phone: string | null;
  label: string;
  itemNames: string[];
  productIds: string[];
  userId: string | null;
}

export interface NewRequest { source: RequestSource; sourceId: string; basis: 'delivered' | 'shipped' | 'paid' | 'completed'; dueAt: Date }

/** The customer's real address: a guest's synthetic login email is never written to. */
const emailOf = (u: any): string | null => {
  const e = String(u?.contactEmail || (u?.isGuest ? '' : u?.email) || '').trim().toLowerCase();
  return e.includes('@') ? e : null;
};

/**
 * The one engine behind "please review": it collects finished sales (delivered orders, completed appointments, in-store
 * sales), waits the seller's delay, sends one link on every channel the store has (email, WhatsApp, SMS), reminds once,
 * and stops as soon as the review arrives. The link needs no account.
 */
@Injectable()
export class ReviewRequestsService {
  private readonly logger = new Logger(ReviewRequestsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly notifications: NotificationsService,
    @InjectModel(ReviewRequest.name) private readonly requestModel: Model<ReviewRequestDocument>,
    @InjectModel(StoreReviewSettings.name) private readonly settingsModel: Model<StoreReviewSettingsDocument>,
    @Optional() private readonly sms?: SmsGatewayService,
    @Optional() private readonly consent?: MessagingConsentService,
  ) {}

  private get r() { return this.db.repositories; }

  // ── Settings ──────────────────────────────────────────────────────────────

  async autoSettings(storeId: string): Promise<AutoReviewSettings> {
    const [saved, notif]: any[] = await Promise.all([
      this.settingsModel.findOne({ storeId }).lean(),
      this.r.storeNotificationSettingsModel.findOne({ storeId }).select('events reviewRequestDelayDays').lean(),
    ]);
    return resolveAutoReview(saved?.auto, { enabled: notif?.events?.review_request?.enabled === true, delayDays: notif?.reviewRequestDelayDays });
  }

  /** Which channels would actually deliver right now. */
  private async readiness(storeId: string) {
    const [wa, smsCfg]: any[] = await Promise.all([
      this.r.storeIntegrationModel.findOne({ storeId, type: 'whatsapp', provider: 'whatsapp_cloud', status: 'connected' }).select('config').lean(),
      this.sms ? this.sms.activeConfig(storeId).catch(() => null) : null,
    ]);
    return {
      whatsappConnected: !!wa,
      whatsappReady: !!wa && resolveWhatsAppEventSettings(wa.config, 'review_request').enabled,
      smsReady: !!smsCfg,
    };
  }

  private async linkState(storeId: string) {
    const [saved, page]: any[] = await Promise.all([
      this.settingsModel.findOne({ storeId }).lean(),
      this.r.storePageModel.findOne({ storeId, slug: REVIEW_SLUG, isDelete: false }).select('status').lean(),
    ]);
    return { linkOn: resolveReviewForm(saved).enabled, pagePublished: page?.status === 'published' };
  }

  async getAuto(storeId: string, sellerId: string) {
    await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    const [settings, channels, link] = await Promise.all([this.autoSettings(storeId), this.readiness(storeId), this.linkState(storeId)]);
    return { success: true, data: { settings, channels, link } };
  }

  async saveAuto(storeId: string, sellerId: string, body: unknown) {
    await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    const patch = validateAutoReviewPatch(body);
    const current = await this.autoSettings(storeId);
    const next: AutoReviewSettings = { ...current, ...patch };
    // Switching it on never reaches back: only sales from this moment are asked about.
    if (next.enabled && (!current.enabled || !next.enabledAt)) next.enabledAt = new Date();
    await this.settingsModel.updateOne({ storeId }, { $set: { auto: next }, $setOnInsert: { storeId } }, { upsert: true });
    // The email's own switch (Settings → Notifications) follows, so there is one truth.
    await this.r.storeNotificationSettingsModel.updateOne(
      { storeId },
      { $set: { 'events.review_request.enabled': next.enabled && next.email }, $setOnInsert: { storeId } },
      { upsert: true },
    );
    return this.getAuto(storeId, sellerId);
  }

  // ── Seller: list, numbers, "ask now" ──────────────────────────────────────

  async list(storeId: string, sellerId: string, page = 1) {
    await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    const limit = 20;
    const p = Math.max(1, Math.floor(page) || 1);
    const [items, total, sent, reviewed, waiting, failed] = await Promise.all([
      this.requestModel.find({ storeId }).sort({ createdAt: -1 }).skip((p - 1) * limit).limit(limit)
        .select('source label customerName status reason dueAt sentAt reviewedAt deliveries createdAt').lean(),
      this.requestModel.countDocuments({ storeId }),
      this.requestModel.countDocuments({ storeId, sentAt: { $ne: null } }),
      this.requestModel.countDocuments({ storeId, status: 'reviewed', sentAt: { $ne: null } }),
      this.requestModel.countDocuments({ storeId, status: 'scheduled' }),
      this.requestModel.countDocuments({ storeId, status: 'failed' }),
    ]);
    return { success: true, data: { items, total, page: p, limit, stats: { sent, reviewed, waiting, failed } } };
  }

  /** The seller presses "Send review request" on one order: it goes at once, whatever the schedule. */
  async sendNow(storeId: string, sellerId: string, orderId: string) {
    await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    if (!isId(orderId)) throw new NotFoundException('Order not found');
    const order: any = await this.r.orderModel.findOne({ _id: orderId, isDelete: false }).select('sellerOrders.storeId').lean();
    if (!order || !(order.sellerOrders ?? []).some((so: any) => String(so.storeId) === storeId)) throw new NotFoundException('Order not found');
    const link = await this.linkState(storeId);
    if (!link.linkOn) throw new BadRequestException('Your review link is switched off. Switch it on under Reviews.');
    if (!link.pagePublished) throw new BadRequestException('Your review page is not published. Open Reviews once to make it, or publish it under Pages.');

    const key = { storeId, source: 'order' as const, sourceId: orderId };
    await this.requestModel.updateOne(key, { $setOnInsert: { ...key, basis: 'delivered', dueAt: new Date(), status: 'scheduled' } }, { upsert: true });
    const request: any = await this.requestModel.findOne(key).lean();
    if (request.status === 'reviewed') throw new BadRequestException('This customer already reviewed this order.');
    if (request.optedOutAt) throw new BadRequestException('This customer asked not to receive review requests.');
    if (request.claimedAt && Date.now() - new Date(request.claimedAt).getTime() < 10 * 60_000) throw new BadRequestException('A request was just sent. Try again in a few minutes.');
    await this.requestModel.updateOne({ _id: request._id }, { $set: { status: 'sending', claimedAt: new Date(), attempts: 0 } });
    const outcome = await this.deliver({ ...request, attempts: 0 }, await this.autoSettings(storeId), new Date());
    if (outcome.status !== 'sent') throw new BadRequestException(outcome.reason ?? 'The request could not be sent.');
    return { success: true, message: 'Review request sent', data: { channels: outcome.channels } };
  }

  // ── "Stop asking me" ──────────────────────────────────────────────────────

  async stopInfo(token: string) {
    const id = verifyReviewStopToken(token);
    const request: any = id && isId(id) ? await this.requestModel.findById(id).select('storeId optedOutAt').lean() : null;
    if (!request) return null;
    const store: any = await this.r.storeModel.findById(request.storeId).select('name').lean();
    return { storeName: String(store?.name ?? 'this store'), stopped: !!request.optedOutAt };
  }

  async stop(token: string): Promise<boolean> {
    const id = verifyReviewStopToken(token);
    if (!id || !isId(id)) return false;
    const request: any = await this.requestModel.findById(id).lean();
    if (!request) return false;
    await this.requestModel.updateOne({ _id: id }, { $set: { optedOutAt: new Date(), remindAt: null } });
    return true;
  }

  /** A review arrived through a link: nothing more is sent about that sale. */
  async markReviewed(storeId: string, source: RequestSource, sourceId: string) {
    await this.requestModel.updateOne(
      { storeId, source, sourceId, status: { $ne: 'reviewed' } },
      { $set: { status: 'reviewed', reviewedAt: new Date(), remindAt: null } },
    );
  }

  // ── Engine ────────────────────────────────────────────────────────────────

  /** Hourly (minute 25). Needs Redis for the single-instance lock, like every other cron. */
  @Cron('25 * * * *')
  async cron() {
    const result = await this.redis.withLock('cron-lock:review-requests', 20 * 60_000, async () => {
      const n = await this.run();
      if (n.sent || n.reminded) this.logger.log(`Review requests: ${n.sent} sent, ${n.reminded} reminded`);
    });
    if (result === 'lock_not_acquired') this.logger.debug('Skipped review requests: another instance holds the lock (or Redis is unavailable)');
  }

  async run(now: Date = new Date()): Promise<{ collected: number; sent: number; reminded: number }> {
    const settings = new Map<string, AutoReviewSettings>();
    let collected = 0;
    for (const storeId of await this.enabledStores()) {
      try {
        const s = await this.autoSettings(storeId);
        if (!s.enabled) continue;
        if (!s.enabledAt) {
          // Stores that had the old email switched on: look back as far as the old job did.
          s.enabledAt = addDays(now, -10);
          await this.settingsModel.updateOne({ storeId }, { $set: { auto: s }, $setOnInsert: { storeId } }, { upsert: true });
        }
        settings.set(storeId, s);
        collected += await this.collect(storeId, s, now);
      } catch (e: any) { this.logger.warn(`Review collection for store ${storeId} failed: ${e?.message}`); }
    }
    const sent = await this.sendDue(settings, now);
    const reminded = await this.sendReminders(settings, now);
    return { collected, sent, reminded };
  }

  private async enabledStores(): Promise<string[]> {
    const [own, legacy]: any[][] = await Promise.all([
      this.settingsModel.find({ 'auto.enabled': true }).select('storeId').lean(),
      this.r.storeNotificationSettingsModel.find({ 'events.review_request.enabled': true }).select('storeId').lean(),
    ]);
    return [...new Set([...own, ...legacy].map((x: any) => String(x.storeId)))];
  }

  private async upsert(storeId: string, x: NewRequest): Promise<number> {
    const key = { storeId, source: x.source, sourceId: x.sourceId };
    const res: any = await this.requestModel.updateOne(key, { $setOnInsert: { ...key, basis: x.basis, dueAt: x.dueAt, status: 'scheduled' } }, { upsert: true });
    if (res?.upsertedCount) return 1;
    // Shipped first, delivered later: ask on the delivery date instead.
    if (x.basis === 'delivered') {
      await this.requestModel.updateOne({ ...key, basis: 'shipped', status: 'scheduled' }, { $set: { basis: 'delivered', dueAt: x.dueAt } });
    }
    return 0;
  }

  private async eachPage(model: any, filter: any, select: string, fn: (row: any) => Promise<void>) {
    for (let skip = 0; skip < 50 * PAGE; skip += PAGE) {
      const rows: any[] = await model.find(filter).sort({ _id: 1 }).skip(skip).limit(PAGE).select(select).lean();
      for (const row of rows) await fn(row);
      if (rows.length < PAGE) return;
    }
  }

  private async collect(storeId: string, s: AutoReviewSettings, now: Date): Promise<number> {
    const floor = addDays(now, -LOOKBACK_DAYS);
    const since = s.enabledAt && s.enabledAt > floor ? s.enabledAt : floor;
    let n = 0;

    await this.eachPage(this.r.orderModel, {
      isDelete: false,
      $or: [
        { sellerOrders: { $elemMatch: { storeId, deliveredAt: { $gte: since } } } },
        { sellerOrders: { $elemMatch: { storeId, shippedAt: { $gte: since } } } },
        { paidAt: { $gte: since }, sellerOrders: { $elemMatch: { storeId, 'items.productType': 'digital' } } },
      ],
    }, 'reviewRequestSentAt paidAt isPaid sellerOrders', async (order) => {
      if (order.reviewRequestSentAt) return; // already asked by the old job
      const so = (order.sellerOrders ?? []).find((x: any) => String(x.storeId) === storeId);
      if (!so || DEAD_ORDER.includes(so.status)) return;
      const base = { source: 'order' as const, sourceId: String(order._id) };
      const items = so.items ?? [];
      if (DELIVERED.includes(so.status) && so.deliveredAt && new Date(so.deliveredAt) >= since) {
        n += await this.upsert(storeId, { ...base, basis: 'delivered', dueAt: addDays(so.deliveredAt, s.delayDays) });
      } else if (order.isPaid && order.paidAt && new Date(order.paidAt) >= since && items.length && items.every((i: any) => i.productType === 'digital')) {
        n += await this.upsert(storeId, { ...base, basis: 'paid', dueAt: addDays(order.paidAt, s.delayDays) });
      } else if (so.status === 'shipped' && so.shippedAt && new Date(so.shippedAt) >= since && !so.pickupReadyAt) {
        n += await this.upsert(storeId, { ...base, basis: 'shipped', dueAt: addDays(so.shippedAt, s.shippedDays) });
      }
    });

    await this.eachPage(this.r.bookingModel, { storeId, status: 'completed', updatedAt: { $gte: since } }, 'date updatedAt', async (b) => {
      // A booking edited long after it happened is not a new visit.
      if (b.date && String(b.date) < since.toISOString().slice(0, 10)) return;
      n += await this.upsert(storeId, { source: 'booking', sourceId: String(b._id), basis: 'completed', dueAt: addDays(b.updatedAt, 1) });
    });

    await this.eachPage(this.r.saleModel, { storeId, status: 'completed', customerId: { $ne: null }, createdAt: { $gte: since } }, 'createdAt', async (sale) => {
      n += await this.upsert(storeId, { source: 'sale', sourceId: String(sale._id), basis: 'completed', dueAt: addDays(sale.createdAt, s.delayDays) });
    });
    return n;
  }

  private async sendDue(settings: Map<string, AutoReviewSettings>, now: Date): Promise<number> {
    if (!settings.size) return 0;
    const due: any[] = await this.requestModel
      .find({ status: 'scheduled', dueAt: { $lte: now }, storeId: { $in: [...settings.keys()] } })
      .sort({ dueAt: 1 }).limit(PAGE).lean();
    let sent = 0;
    for (const d of due) {
      try {
        const claimed: any = await this.requestModel.findOneAndUpdate({ _id: d._id, status: 'scheduled' }, { $set: { status: 'sending', claimedAt: now } });
        if (!claimed) continue;
        if (new Date(d.dueAt) < addDays(now, -STALE_DAYS)) {
          await this.requestModel.updateOne({ _id: d._id }, { $set: { status: 'skipped', reason: 'Too long ago to ask' } });
          continue;
        }
        const link = await this.linkState(d.storeId);
        if (!link.linkOn || !link.pagePublished) {
          await this.requestModel.updateOne({ _id: d._id }, { $set: { status: 'scheduled', dueAt: addDays(now, 1), reason: link.linkOn ? 'Your review page is not published' : 'Your review link is switched off' } });
          continue;
        }
        const out = await this.deliver(d, settings.get(d.storeId)!, now);
        if (out.status === 'sent') sent++;
      } catch (e: any) {
        this.logger.warn(`Review request ${d._id} failed: ${e?.message}`);
        await this.requestModel.updateOne({ _id: d._id, status: 'sending' }, { $set: { status: 'failed', reason: 'Something went wrong while sending' } });
      }
    }
    return sent;
  }

  private async sendReminders(settings: Map<string, AutoReviewSettings>, now: Date): Promise<number> {
    if (!settings.size) return 0;
    const due: any[] = await this.requestModel
      .find({ status: 'sent', remindAt: { $ne: null, $lte: now }, remindedAt: null, storeId: { $in: [...settings.keys()] } })
      .sort({ remindAt: 1 }).limit(PAGE).lean();
    let n = 0;
    for (const d of due) {
      try {
        const claimed: any = await this.requestModel.findOneAndUpdate({ _id: d._id, remindedAt: null }, { $set: { remindedAt: now, remindAt: null } });
        if (!claimed) continue;
        const s = settings.get(d.storeId)!;
        if (!s.reminder) continue;
        const target = await this.target(d);
        if (typeof target === 'string') continue;
        if (await this.hasReviewed(d, target)) { await this.markReviewed(d.storeId, d.source, d.sourceId); continue; }
        if (await this.optedOut(d.storeId, target)) continue;
        const results = await this.sendOn(d, target, s);
        if (results.length) {
          await this.requestModel.updateOne({ _id: d._id }, { $push: { deliveries: { $each: results.map((x) => ({ ...x, kind: 'reminder', at: now })) } } });
          if (results.some((x) => x.ok)) n++;
        }
      } catch (e: any) { this.logger.warn(`Review reminder ${d._id} failed: ${e?.message}`); }
    }
    return n;
  }

  /** Sends one claimed request and records what happened. */
  private async deliver(d: any, s: AutoReviewSettings, now: Date): Promise<{ status: string; reason?: string; channels?: string[] }> {
    const finish = async (status: string, reason: string | null, extra: Record<string, unknown> = {}) => {
      await this.requestModel.updateOne({ _id: d._id }, { $set: { status, reason, ...extra } });
      return { status, reason: reason ?? undefined };
    };
    const target = await this.target(d);
    if (typeof target === 'string') return finish('skipped', target);
    const who = { customerName: target.name, label: target.label, email: target.email, phone: target.phone };
    if (await this.hasReviewed(d, target)) return finish('reviewed', null, { ...who, reviewedAt: now });
    if (await this.optedOut(d.storeId, target)) return finish('skipped', 'The customer asked not to be contacted about reviews', who);
    if (!target.email && !target.phone) return finish('skipped', 'No email or phone number for this customer', who);

    const results = await this.sendOn(d, target, s);
    const ok = results.filter((x) => x.ok);
    if (results.length) await this.requestModel.updateOne({ _id: d._id }, { $push: { deliveries: { $each: results.map((x) => ({ ...x, kind: 'request', at: now })) } } });
    if (!ok.length) {
      const attempts = (d.attempts ?? 0) + 1;
      if (!results.length) return finish('skipped', 'No channel is switched on for this customer', { ...who, attempts });
      return attempts < MAX_ATTEMPTS
        ? finish('scheduled', 'Sending failed, will try again', { ...who, attempts, dueAt: new Date(now.getTime() + 6 * 3600_000) })
        : finish('failed', 'Could not be delivered', { ...who, attempts });
    }
    await this.requestModel.updateOne({ _id: d._id }, { $set: { ...who, status: 'sent', reason: null, sentAt: now, remindAt: s.reminder ? addDays(now, s.reminderDays) : null, remindedAt: null } });
    return { status: 'sent', channels: ok.map((x) => x.channel) };
  }

  /** Who to ask and about what, read fresh from the sale; a string says why nobody should be asked. */
  private async target(d: any): Promise<Target | string> {
    if (d.source === 'order') {
      const order: any = await this.r.orderModel.findOne({ _id: d.sourceId, isDelete: false }).select('orderNumber userId paymentStatus shippingAddress sellerOrders').lean();
      const so = (order?.sellerOrders ?? []).find((x: any) => String(x.storeId) === d.storeId);
      if (!so) return 'The order no longer exists';
      if (DEAD_ORDER.includes(so.status) || order.paymentStatus === 'refunded' || Number(so.refundedTotal) > 0) return 'The order was cancelled or refunded';
      const items = (so.items ?? []).filter((i: any) => i.status !== 'cancelled' && !OPEN_RETURN.includes(i.returnStatus));
      if (!items.length) return 'Every item was cancelled or returned';
      const user: any = order.userId && isId(order.userId) ? await this.r.userModel.findById(order.userId).select('name email contactEmail isGuest').lean() : null;
      return {
        name: String((user?.isGuest ? order.shippingAddress?.recipientName : user?.name) || order.shippingAddress?.recipientName || user?.name || ''),
        email: emailOf(user),
        phone: order.shippingAddress?.phoneNumber ?? null,
        label: `#${order.orderNumber}`,
        itemNames: items.map((i: any) => String(i.name)),
        productIds: [...new Set<string>(items.map((i: any) => String(i.productId)))],
        userId: order.userId ? String(order.userId) : null,
      };
    }
    if (d.source === 'booking') {
      const b: any = await this.r.bookingModel.findOne({ _id: d.sourceId, storeId: d.storeId }).lean();
      if (!b || b.status !== 'completed') return 'The appointment did not take place';
      const user: any = isId(b.buyerId) ? await this.r.userModel.findById(b.buyerId).select('name email contactEmail isGuest').lean() : null;
      const service: any = await this.r.bookableServiceModel.findOne({ _id: b.serviceId, storeId: d.storeId }).select('name').lean();
      const own = String(b.customerEmail ?? '').trim().toLowerCase();
      return {
        name: String(b.customerName || user?.name || ''),
        email: own.includes('@') ? own : emailOf(user),
        phone: b.customerPhone ?? null,
        label: String(service?.name ?? 'Appointment'),
        itemNames: [String(service?.name ?? 'Appointment')],
        productIds: [],
        userId: null,
      };
    }
    const sale: any = await this.r.saleModel.findOne({ _id: d.sourceId, storeId: d.storeId }).select('saleNumber status customerId items').lean();
    if (!sale || sale.status !== 'completed') return 'The sale was voided or refunded';
    const items = (sale.items ?? []).filter((i: any) => i.productId && !(Number(i.refundedQty) > 0));
    if (!items.length) return 'Nothing in this sale can be reviewed';
    const c: any = sale.customerId && isId(sale.customerId) ? await this.r.posCustomerModel.findOne({ _id: sale.customerId, storeId: d.storeId, isDelete: false }).lean() : null;
    if (!c) return 'No customer on this sale';
    return {
      name: String(c.name ?? ''),
      email: c.email ? String(c.email).trim().toLowerCase() : null,
      phone: c.phone ?? null,
      label: String(sale.saleNumber ?? 'Sale'),
      itemNames: items.map((i: any) => String(i.name)),
      productIds: [...new Set<string>(items.map((i: any) => String(i.productId)))],
      userId: c.userId ?? null,
    };
  }

  private async hasReviewed(d: any, t: Target): Promise<boolean> {
    const { ratingModel } = this.r;
    const own: any = await ratingModel.findOne({
      storeId: d.storeId, isDelete: false,
      $or: [{ requestRef: `${d.source}:${d.sourceId}` }, ...(d.source === 'order' ? [{ orderId: d.sourceId }] : [])],
    }).select('_id').lean();
    if (own) return true;
    if (!t.userId || !t.productIds.length) return false;
    const rows: any[] = await ratingModel.find({ userId: t.userId, productId: { $in: t.productIds }, isDelete: false }).select('productId').lean();
    return new Set(rows.map((x) => String(x.productId))).size >= t.productIds.length;
  }

  /** "Stop asking me" covers every later sale of this store to the same person. */
  private async optedOut(storeId: string, t: Target): Promise<boolean> {
    const or: any[] = [];
    if (t.email) or.push({ email: t.email });
    if (t.phone) or.push({ phone: t.phone });
    return or.length ? !!(await this.requestModel.exists({ storeId, optedOutAt: { $ne: null }, $or: or })) : false;
  }

  /** Every channel the seller switched on and the customer can be reached by. The same link on each. */
  private async sendOn(d: any, t: Target, s: AutoReviewSettings): Promise<{ channel: string; ok: boolean }[]> {
    const storeId = String(d.storeId);
    const store: any = await this.r.storeModel.findById(storeId).select('name slug primaryDomain').lean();
    if (!store) return [];
    const url = `${storefrontOrigin(store)}/${REVIEW_SLUG}?o=${encodeURIComponent(signReviewOrderToken(d.sourceId, storeId, 180, d.source))}`;
    const out: { channel: string; ok: boolean }[] = [];
    const storeName = String(store.name ?? 'our store');

    if (s.email && t.email) {
      const stopUrl = `${API_PUBLIC_ORIGIN}/api/public/review-requests/stop/${signReviewStopToken(String(d._id))}`;
      const result = await this.notifications.sendCustomerEmail({
        to: t.email, storeId, event: 'review_request',
        orderId: d.source === 'order' ? String(d.sourceId) : null,
        vars: { customerName: t.name, orderNumber: t.label.replace(/^#/, ''), itemList: t.itemNames.map((n) => `• ${n}`).join('\n'), reviewUrl: url },
        cta: { label: 'Write a review', url },
        extraHtml: `<p style="margin:16px 0 0;font-size:12px;color:#8a8a8a;text-align:center"><a href="${stopUrl}" style="color:#8a8a8a">Stop review requests from this store</a></p>`,
      });
      if (result !== 'disabled') out.push({ channel: 'email', ok: result === 'sent' });
    }

    const phone = t.phone ? contactKey(t.phone) : null;
    if (phone) {
      const ready = await this.readiness(storeId);
      const allowed = async (channel: 'whatsapp' | 'sms') => !this.consent || (await this.consent.statusFor(storeId, channel, [phone])).get(phone) !== 'opted_out';
      if (s.whatsapp && ready.whatsappReady && (await allowed('whatsapp'))) {
        const ok = await this.notifications.sendWhatsAppNow({ storeId, to: phone, event: 'review_request', vars: { customer_name: t.name || 'there', store_name: storeName, review_url: url, order_number: t.label.replace(/^#/, '') } });
        out.push({ channel: 'whatsapp', ok });
      }
      if (s.sms && ready.smsReady && this.sms && (await allowed('sms'))) {
        const res = await this.sms.sendTransactional(storeId, phone, `${storeName}: how did we do? Leave a review: ${url}`);
        out.push({ channel: 'sms', ok: res.success });
      }
    }
    return out;
  }
}
