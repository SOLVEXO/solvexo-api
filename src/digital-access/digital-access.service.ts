import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { DigitalAccess, DigitalAccessDocument, DeliveryLog, DeliveryDocument } from './digital-access.schema';
import { DigitalMailerService } from './digital-mailer.service';
import { LicensesService } from '../licenses/licenses.service';
import { GiftCardsService } from '../gift-cards/gift-cards.service';
import { TicketsService } from '../tickets/tickets.service';
import { isStreamableMime } from '../common/digital-stream-token.util';
import { ORDER_CHANGED, ORDER_DISPUTED, orderEvents } from '../common/order-events';
import { unionScopes, variantFileScope } from '../common/digital-file-scope.util';

export interface CanResult {
  allowed: boolean;
  reason?: string;
  access?: DigitalAccessDocument;
  /** Files the customer may open: the indexes of every ACTIVE purchase added up; null = all files. Only set for kind 'file'. */
  fileIndexes?: number[] | null;
}

const DEAD_ITEM = ['cancelled', 'refunded'];

@Injectable()
export class DigitalAccessService implements OnModuleInit {
  private readonly logger = new Logger(DigitalAccessService.name);
  private pending = new Set<string>();

  constructor(
    private readonly db: DatabaseService,
    @InjectModel(DigitalAccess.name) readonly accessModel: Model<DigitalAccessDocument>,
    @InjectModel(DeliveryLog.name) readonly logModel: Model<DeliveryDocument>,
    @Optional() private readonly mailer?: DigitalMailerService,
    @Optional() private readonly licenses?: LicensesService,
    @Optional() private readonly tickets?: TicketsService,
    @Optional() private readonly giftCards?: GiftCardsService,
  ) {}

  onModuleInit() {
    orderEvents.on(ORDER_CHANGED, (id: string) => this.queueOrder(id));
    orderEvents.on(ORDER_DISPUTED, (ids: string[]) => {
      this.revokeDisputed(ids).catch((e) => this.logger.warn(`chargeback revoke failed: ${e?.message}`));
    });
  }

  /** Several writes to one order in a row (very common) are handled once. */
  private queueOrder(orderId: string) {
    if (this.pending.has(orderId)) return;
    this.pending.add(orderId);
    setTimeout(() => {
      this.pending.delete(orderId);
      this.onOrderChanged(orderId).catch((e) => this.logger.warn(`digital sync of order ${orderId} failed: ${e?.message}`));
    }, 250);
  }

  /**
   * Event-driven grant / revoke. Paid order => grant (idempotent, mails once); cancelled / refunded item =>
   * its access is revoked. Reconcile on read stays as the safety net for anything this misses.
   */
  async onOrderChanged(orderId: string): Promise<void> {
    const order: any = await this.db.repositories.orderModel.findOne({ _id: orderId, isDelete: false }).lean();
    if (!order || order.importedFrom) return; // imported sales history grants nothing
    const hasDigital = (order.sellerOrders ?? []).some((so: any) => (so.items ?? []).some((i: any) => i.type === 'digital'));
    if (!hasDigital) return;
    // Gift card products: one card per unit once paid; disabled when the line is cancelled / refunded.
    if (this.giftCards) await this.giftCards.syncForOrder(order).catch((e) => this.logger.warn(`gift card issue for order ${orderId} failed: ${e?.message}`));
    for (const storeId of new Set<string>((order.sellerOrders ?? []).map((so: any) => String(so.storeId)))) {
      await this.grantForOrder(order, storeId);
    }
    // Event seats follow the order from the moment it exists (an unpaid COD order keeps its seats too).
    if (this.tickets) await this.tickets.claimSeatsForOrder(order).catch((e) => this.logger.warn(`seat claim for order ${orderId} failed: ${e?.message}`));
    // License keys are issued at payment time too (not only when the buyer first opens /licenses). A failure here must not stop the revoke pass below.
    if (order.isPaid && this.licenses) {
      await this.licenses.issueForOrder(orderId).catch((e) => this.logger.warn(`license issue for order ${orderId} failed: ${e?.message}`));
    }
    // Event tickets (one per unit) are made at payment time too; they are voided live when the order is cancelled / refunded.
    if (order.isPaid && this.tickets) {
      await this.tickets.issueForOrder(orderId).catch((e) => this.logger.warn(`ticket issue for order ${orderId} failed: ${e?.message}`));
      await this.mailTickets(orderId);
    }
    await this.reconcileOrder(orderId);
  }

  private readonly ticketResendAt = new Map<string, number>();

  /** Seller "Resend e-mail" for a ticket: mails the buyer's valid tickets of that order + product again (with the PDF). At most once per 30 s per ticket. */
  async resendTickets(storeId: string, ticketId: string): Promise<{ result: 'sent' | 'disabled' | 'failed' | 'skipped' }> {
    if (!this.tickets || !this.mailer) throw new BadRequestException('Ticket e-mails are not available');
    const now = Date.now();
    for (const [k, at] of this.ticketResendAt) if (now - at > 30_000) this.ticketResendAt.delete(k);
    if (this.ticketResendAt.has(ticketId)) throw new HttpException('This ticket was e-mailed a moment ago. Wait 30 seconds.', HttpStatus.TOO_MANY_REQUESTS);
    const batch = await this.tickets.batchForResend(storeId, ticketId);
    if (!batch) throw new NotFoundException('No valid ticket to send (it may be refunded or cancelled)');
    this.ticketResendAt.set(ticketId, now);
    const result = await this.mailer.ticketsIssued(batch.storeId, batch.customerId, batch);
    if (result === 'failed') this.ticketResendAt.delete(ticketId); // a failed send may be retried at once
    return { result };
  }

  /** E-mails the tickets of a freshly paid order with their PDF, once. A failed send hands the claim back so the next event retries;
   *  a switched-off e-mail or a buyer with no real address is final. Never throws into the payment path. */
  private async mailTickets(orderId: string): Promise<void> {
    if (!this.tickets || !this.mailer) return;
    try {
      for (const batch of await this.tickets.claimForMail(orderId)) {
        const result = await this.mailer.ticketsIssued(batch.storeId, batch.customerId, batch);
        if (result === 'failed') await this.tickets.releaseMailClaim(batch.ticketIds);
      }
    } catch (e: any) {
      this.logger.warn(`ticket mail for order ${orderId} failed: ${e?.message}`);
    }
  }

  /** Chargeback: withdraw every access created by these orders (the seller can grant it again if the dispute is won). */
  async revokeDisputed(orderIds: string[]): Promise<number> {
    let n = 0;
    for (const id of orderIds) {
      await this.giftCards?.disableForOrder(id);
      const order: any = await this.db.repositories.orderModel.findOne({ _id: id }).select('sellerOrders.storeId').lean();
      for (const storeId of new Set<string>((order?.sellerOrders ?? []).map((s: any) => String(s.storeId)))) n += await this.revokeForOrder(storeId, id, 'chargeback');
    }
    return n;
  }

  /** Revoke the access of every item of this order that was cancelled or refunded. */
  async reconcileOrder(orderId: string): Promise<number> {
    const rows = await this.accessModel.find({ sourceOrderId: orderId, status: 'active' });
    let revoked = 0;
    for (const r of rows) {
      const fresh = await this.reconcile(r);
      if (fresh.status === 'revoked') revoked++;
    }
    return revoked;
  }

  /** Mail every customer who currently has active access to this product about a new file version. */
  async notifyFileUpdated(storeId: string, productId: string, v: { productName: string; fileName: string; version: string; changelog: string | null }): Promise<number> {
    if (!this.mailer) return 0;
    const rows = await this.accessModel.find({ storeId, resourceKind: 'file', resourceRef: productId, status: 'active' }).select('customerId').limit(5000).lean();
    const seen = new Set<string>();
    for (const r of rows) {
      if (seen.has(r.customerId)) continue;
      seen.add(r.customerId);
      void this.mailer.fileUpdated(storeId, r.customerId, v);
    }
    return seen.size;
  }

  /** expiry date for a product's link-expiry setting, counted from now */
  private expiryFor(product: any): Date | null {
    const days = product?.digital?.linkExpiryDays;
    return days ? new Date(Date.now() + days * 86_400_000) : null;
  }

  /**
   * Idempotent grant for every digital item of a PAID order that belongs to `storeId`.
   * Safe to call repeatedly (unique index + $setOnInsert); never re-activates a revoked record.
   */
  async grantForOrder(order: any, storeId: string): Promise<number> {
    if (!order?.isPaid) return 0;
    const { productModel } = this.db.repositories;
    let granted = 0;
    for (const so of order.sellerOrders ?? []) {
      if (so.storeId !== storeId) continue;
      for (const item of so.items ?? []) {
        if (item.type !== 'digital' || item.giftCardValue != null || DEAD_ITEM.includes(item.status)) continue;
        const product: any = await productModel.findOne({ _id: item.productId, storeId }).select('digital').lean();
        let res: { upsertedCount?: number };
        try {
          res = await this.accessModel.updateOne(
          {
            storeId,
            customerId: order.userId,
            resourceKind: 'file',
            resourceRef: String(item.productId),
            sourceOrderItemId: String(item._id),
          },
          {
            $setOnInsert: {
              grantedBy: 'purchase',
              sourceOrderId: String(order._id),
              variantId: item.variantId ? String(item.variantId) : null,
              expiresAt: this.expiryFor(product),
              status: 'active',
              audit: [{ at: new Date(), action: 'granted', by: 'system', note: 'paid order' }],
            },
          },
          { upsert: true },
          );
        } catch (e: any) {
          // two API copies / two webhook deliveries upserting the same record at once: the loser gets a duplicate-key error.
          // The record exists, so just go on with the other items of the order (never abort the whole order).
          if (e?.code === 11000) continue;
          throw e;
        }
        if (res.upsertedCount) granted++;
        granted += await this.grantBundleMembers(order, storeId, item, product);
      }
    }
    await this.mailPurchase(String(order._id), storeId);
    return granted;
  }

  /**
   * Digital bundle: the bundle's order item also gives access to every member product (own record per member, same
   * order item id, so a refund / cancel of the bundle revokes them all). Members get no mail of their own: the bundle's
   * purchase mail is the only one (mailedAt is set on insert).
   */
  private async grantBundleMembers(order: any, storeId: string, item: any, bundle: any): Promise<number> {
    const ids: string[] = (bundle?.digital?.bundleProductIds ?? []).map(String);
    if (!ids.length) return 0;
    const members: any[] = await this.db.repositories.productModel.find({ _id: { $in: ids }, storeId, type: 'digital', isDelete: false }).select('_id').lean();
    let granted = 0;
    for (const m of members) {
      try {
        const res = await this.accessModel.updateOne(
          { storeId, customerId: order.userId, resourceKind: 'file', resourceRef: String(m._id), sourceOrderItemId: String(item._id) },
          { $setOnInsert: {
            grantedBy: 'purchase', sourceOrderId: String(order._id), variantId: null, expiresAt: this.expiryFor(bundle), status: 'active',
            mailedAt: new Date(), audit: [{ at: new Date(), action: 'granted', by: 'system', note: 'part of a bundle' }],
          } },
          { upsert: true },
        );
        if (res.upsertedCount) granted++;
      } catch (e: any) {
        if (e?.code !== 11000) throw e;
      }
    }
    return granted;
  }

  /**
   * "Your downloads are ready" mail, at most once per access record. The mail is claimed with a conditional update
   * (mailedAt null -> now) BEFORE it is sent, so duplicate webhook deliveries, parallel events and retries cannot
   * send it twice, and a crash between the grant and the mail is repaired by the next event (mailedAt still null).
   * Only records created in the last 24 h are mailed: older ones (granted before this guard existed) never get a surprise mail.
   */
  private async mailPurchase(orderId: string, storeId: string): Promise<void> {
    if (!this.mailer) return;
    const rows = await this.accessModel.find({
      storeId, sourceOrderId: orderId, resourceKind: 'file', status: 'active', mailedAt: null,
      createdAt: { $gte: new Date(Date.now() - 24 * 3_600_000) },
    });
    for (const r of rows) {
      const claim = await this.accessModel.updateOne({ _id: r._id, mailedAt: null }, { $set: { mailedAt: new Date() } });
      if (!claim.modifiedCount) continue;
      const product: any = await this.db.repositories.productModel.findOne({ _id: r.resourceRef, storeId }).select('name').lean();
      void this.mailer.purchaseDelivered(storeId, r.customerId, product?.name ?? 'your purchase');
    }
  }

  /** Grants from every paid order of this customer in this store (covers orders placed before DigitalAccess existed). */
  async ensureFromOrders(storeId: string, customerId: string, productId?: string): Promise<void> {
    const { orderModel } = this.db.repositories;
    const filter: any = { userId: customerId, isPaid: true, isDelete: false, 'sellerOrders.storeId': storeId };
    if (productId) {
      // The product may have been bought directly OR as a member of a bundle.
      const bundles: any[] = await this.db.repositories.productModel.find({ storeId, type: 'digital', isDelete: false, 'digital.bundleProductIds': productId }).select('_id').lean();
      filter['sellerOrders.items.productId'] = bundles.length ? { $in: [productId, ...bundles.map((b) => String(b._id))] } : productId;
    }
    const orders = await orderModel.find(filter).limit(200).lean();
    for (const o of orders) await this.grantForOrder(o, storeId);
  }

  /** Sync an access record with its source order item: refund / cancel => revoked, past expiry => expired. */
  private async reconcile(access: DigitalAccessDocument): Promise<DigitalAccessDocument> {
    if (access.status === 'revoked') return access;
    if (access.expiresAt && access.expiresAt.getTime() < Date.now()) {
      if (access.status !== 'expired') {
        access.status = 'expired';
        await access.save();
      }
      return access;
    }
    if (access.grantedBy === 'purchase' && access.sourceOrderId) {
      const order: any = await this.db.repositories.orderModel.findOne({ _id: access.sourceOrderId }).lean();
      const item = order?.sellerOrders?.flatMap((s: any) => s.items).find((i: any) => String(i._id) === access.sourceOrderItemId);
      if (!order || order.isDelete || !item || DEAD_ITEM.includes(item.status)) {
        await this.revoke(access, 'system', 'order item cancelled or refunded');
      }
    }
    return access;
  }

  /** THE gate. Server-side only, always scoped by storeId + customer. */
  async can(storeId: string, customerId: string, resource: { kind: string; ref: string }): Promise<CanResult> {
    if (!storeId || !customerId) return { allowed: false, reason: 'no_context' };
    if (resource.kind === 'file') await this.ensureFromOrders(storeId, customerId, resource.ref);
    const records = await this.accessModel.find({ storeId, customerId, resourceKind: resource.kind, resourceRef: resource.ref });
    let reason = 'no_access';
    let first: DigitalAccessDocument | null = null;
    const scopes: (number[] | null)[] = [];
    for (const r of records) {
      const fresh = await this.reconcile(r);
      if (fresh.status === 'active') {
        first ??= fresh;
        // Several purchases of different versions add up (Basic + Pro = both file sets).
        if (resource.kind === 'file') scopes.push(await variantFileScope(this.db.repositories.productVariantModel as any, (fresh as any).variantId));
        continue;
      }
      reason = fresh.status;
    }
    if (first) return { allowed: true, access: first, ...(resource.kind === 'file' ? { fileIndexes: unionScopes(scopes) } : {}) };
    return { allowed: false, reason };
  }

  async revoke(access: DigitalAccessDocument, by: string, note: string): Promise<void> {
    access.status = 'revoked';
    access.audit.push({ at: new Date(), action: 'revoked', by, note });
    await access.save();
  }

  /** Revoke every purchase access created by an order (refund / chargeback / cancel). */
  async revokeForOrder(storeId: string, orderId: string, note = 'order refunded'): Promise<number> {
    const res = await this.accessModel.updateMany(
      { storeId, sourceOrderId: orderId, status: { $ne: 'revoked' } },
      { $set: { status: 'revoked' }, $push: { audit: { at: new Date(), action: 'revoked', by: 'system', note } } },
    );
    return res.modifiedCount;
  }

  // ---- seller actions (store scoped; wrong store => 404, no existence leak) ----

  private async findForStore(storeId: string, id: string): Promise<DigitalAccessDocument> {
    const a = await this.accessModel.findOne({ _id: id, storeId }).catch(() => null);
    if (!a) throw new NotFoundException('Access not found');
    return a;
  }

  async sellerRevoke(storeId: string, id: string, by: string) {
    const a = await this.findForStore(storeId, id);
    await this.revoke(a, by, 'seller revoked');
    return { success: true };
  }

  async sellerResetLimit(storeId: string, id: string, by: string) {
    const a = await this.findForStore(storeId, id);
    a.downloadCount = 0;
    a.audit.push({ at: new Date(), action: 'limit_reset', by, note: '' });
    await a.save();
    return { success: true };
  }

  /** Resend = reactivate (unless revoked by a refund) and restart the expiry from now. */
  async sellerResend(storeId: string, id: string, by: string) {
    const a = await this.findForStore(storeId, id);
    if (a.status === 'revoked') throw new ForbiddenException('Access was revoked; grant it again manually');
    const product: any = await this.db.repositories.productModel.findOne({ _id: a.resourceRef, storeId }).select('digital').lean();
    a.status = 'active';
    a.expiresAt = this.expiryFor(product);
    a.audit.push({ at: new Date(), action: 'resent', by, note: '' });
    await a.save();
    return { success: true };
  }

  /** 30-day digital sales + delivery counters + what needs the seller's attention. */
  async stats(storeId: string) {
    const since = new Date(Date.now() - 30 * 86_400_000);
    const [orders, ok, denied, flagged] = await Promise.all([
      this.db.repositories.orderModel.find({ isPaid: true, isDelete: false, createdAt: { $gte: since }, 'sellerOrders.storeId': storeId }).select('sellerOrders').limit(5000).lean(),
      this.logModel.countDocuments({ storeId, outcome: 'ok', at: { $gte: since } }),
      this.logModel.countDocuments({ storeId, outcome: { $ne: 'ok' }, at: { $gte: since } }),
      this.accessModel.countDocuments({ storeId, flagged: true, status: 'active' }),
    ]);
    let revenue = 0;
    let items = 0;
    for (const o of orders as any[]) for (const so of o.sellerOrders ?? []) if (so.storeId === storeId) for (const it of so.items ?? []) {
      if (it.type === 'digital' && !['cancelled', 'refunded'].includes(it.status)) { revenue += Number(it.totalPrice) || 0; items++; }
    }
    return { last30Days: { digitalRevenue: Math.round(revenue * 100) / 100, digitalItemsSold: items, deliveries: ok, deniedOrFailed: denied }, flaggedAccess: flagged };
  }

  /** Store-level digital settings (today: what happens when one customer downloads from many IPs). */
  async getSettings(storeId: string) {
    const s: any = await this.db.repositories.storeModel.findOne({ _id: storeId }).select('digitalAbuseMode digitalDisabled').lean();
    return { abuseMode: s?.digitalAbuseMode === 'off' || s?.digitalAbuseMode === 'block' ? s.digitalAbuseMode : 'soft-flag', pausedByPlatform: !!s?.digitalDisabled };
  }

  async updateSettings(storeId: string, body: any) {
    const mode = body?.abuseMode;
    if (!['off', 'soft-flag', 'block'].includes(mode)) throw new BadRequestException('abuseMode must be off, soft-flag or block');
    await this.db.repositories.storeModel.updateOne({ _id: storeId }, { $set: { digitalAbuseMode: mode } });
    return this.getSettings(storeId);
  }

  /** Reports: top downloaded products and a per-day delivery count for the last 30 days. */
  async reports(storeId: string) {
    const since = new Date(Date.now() - 30 * 86_400_000);
    const [top, perDay] = await Promise.all([
      this.logModel.aggregate([
        { $match: { storeId, outcome: 'ok', at: { $gte: since }, productId: { $ne: null } } },
        { $group: { _id: '$productId', deliveries: { $sum: 1 }, customers: { $addToSet: '$customerId' } } },
        { $project: { deliveries: 1, customers: { $size: '$customers' } } },
        { $sort: { deliveries: -1 } }, { $limit: 20 },
      ]),
      this.logModel.aggregate([
        { $match: { storeId, at: { $gte: since } } },
        { $group: { _id: { day: { $dateToString: { format: '%Y-%m-%d', date: '$at' } }, outcome: '$outcome' }, n: { $sum: 1 } } },
        { $sort: { '_id.day': 1 } },
      ]),
    ]);
    const products: any[] = await this.db.repositories.productModel.find({ _id: { $in: top.map((t: any) => t._id) }, storeId }).select('name').lean();
    const name = new Map(products.map((p) => [String(p._id), p.name]));
    return {
      topProducts: top.map((t: any) => ({ productId: t._id, name: name.get(String(t._id)) ?? 'Deleted product', deliveries: t.deliveries, customers: t.customers })),
      perDay: perDay.map((d: any) => ({ day: d._id.day, outcome: d._id.outcome, count: d.n })),
    };
  }

  async listForOrder(storeId: string, orderId: string) {
    return this.accessModel.find({ storeId, sourceOrderId: orderId }).lean();
  }

  async deliveryLog(storeId: string, pg: { page: number; limit: number; skip: number } = { page: 1, limit: 20, skip: 0 }, opts: { customerId?: string; outcome?: string } = {}) {
    const filter: any = { storeId };
    if (opts.customerId) filter.customerId = opts.customerId;
    if (opts.outcome === 'ok' || opts.outcome === 'denied' || opts.outcome === 'failed') filter.outcome = opts.outcome;
    const [items, total] = await Promise.all([
      this.logModel.find(filter).sort({ at: -1 }).skip(pg.skip).limit(pg.limit).lean(),
      this.logModel.countDocuments(filter),
    ]);
    return { items, total, page: pg.page, limit: pg.limit };
  }

  /** Buyer library: every active access with its product's visible (non-archived) files. */
  async library(storeId: string, customerId: string) {
    await this.ensureFromOrders(storeId, customerId);
    const docs = await this.accessModel.find({ storeId, customerId, resourceKind: 'file' });
    const out: any[] = [];
    for (const doc of docs) {
      const fresh = await this.reconcile(doc);
      if (fresh.status !== 'active') continue;
      const p: any = await this.db.repositories.productModel.findOne({ _id: doc.resourceRef, storeId }).select('name images digital').lean();
      if (!p?.digital) continue;
      // A bought "version" opens only its own files (null = every file).
      const scope = await variantFileScope(this.db.repositories.productVariantModel as any, (doc as any).variantId);
      out.push({
        accessId: String(doc._id),
        productId: String(p._id),
        name: p.name,
        image: p.images?.[0] ?? null,
        expiresAt: doc.expiresAt,
        downloadLimit: p.digital.downloadLimit,
        downloadsUsed: doc.downloadCount,
        accessLinks: (p.digital.accessLinks ?? []).map((l: any) => ({ label: l.label, url: l.url, position: l.position ?? 0 })).sort((a: any, b: any) => a.position - b.position),
        files: (p.digital.files ?? [])
          .map((f: any, fileIndex: number) => ({ fileIndex, mimeType: f.mimeType ?? null, canStream: isStreamableMime(f.mimeType), streamOnly: !!f.streamOnly, name: f.name, label: f.label ?? null, version: f.version ?? null, updatedAt: f.updatedAt ?? null, changelog: f.changelog ?? null, size: f.size ?? null, archived: !!f.archived, position: f.position ?? 0 }))
          .map((f: any, fileIndex: number) => ({ fileIndex, name: f.name, label: f.label ?? null, version: f.version ?? null, updatedAt: f.updatedAt ?? null, changelog: f.changelog ?? null, size: f.size ?? null, archived: !!f.archived, position: f.position ?? 0 }))
          .filter((f: any) => !f.archived && (scope === null || scope.includes(f.fileIndex)))
          .sort((a: any, b: any) => a.position - b.position),
      });
    }
    return out;
  }
}
