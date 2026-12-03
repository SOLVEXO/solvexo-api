/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { promises as dns } from 'dns';
import { Model, Types } from 'mongoose';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { decryptCredential, encryptCredential } from '../common/credential-encryption.util';
import { ORDER_CHANGED, orderEvents } from '../common/order-events';
import { RESOURCE_CHANGED, resourceEvents, type ResourceChange } from '../common/resource-events';
import { DatabaseService } from '../database/databaseservice';
import { RedisService } from '../redis/redis.service';
import { isPrivateIp } from '../messaging-channels/sms.util';
import { WebhookDelivery, WebhookDeliveryDocument, WebhookSubscription, WebhookSubscriptionDocument } from './merchant-api.schema';
import { AUTO_DISABLE_AFTER, EVENT_SCOPE, MAX_TOKEN_WEBHOOKS, WEBHOOK_EVENTS, nextDelayMs, newSecret, scopeAllows, signPayload, validEvents, validateWebhookUrl, type ApiScope, type WebhookEvent } from './merchant-api.util';

const MAX_SUBSCRIPTIONS = 10;
const hint = (s: string) => `…${s.slice(-4)}`;

@Injectable()
export class MerchantWebhooksService implements OnModuleInit {
  private readonly log = new Logger(MerchantWebhooksService.name);
  constructor(
    @InjectModel(WebhookSubscription.name) private readonly subs: Model<WebhookSubscriptionDocument>,
    @InjectModel(WebhookDelivery.name) private readonly deliveries: Model<WebhookDeliveryDocument>,
    private readonly db: DatabaseService,
    private readonly activity: ActivityLogService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private readonly pendingResource = new Map<string, NodeJS.Timeout>();

  onModuleInit() {
    orderEvents.on(ORDER_CHANGED, (id: string) => { void this.fromOrder(id).catch((e) => this.log.warn(`order webhook: ${e?.message}`)); });
    resourceEvents.on(RESOURCE_CHANGED, (c: ResourceChange) => this.onResourceChanged(c));
  }

  /** New customers fire at once; product / stock writes are coalesced (a burst of writes to one record becomes one event). */
  private onResourceChanged(c: ResourceChange) {
    const run = () => { void this.fromResource(c).catch((e) => this.log.warn(`resource webhook: ${e?.message}`)); };
    if (c.created) return run();
    const key = `${c.kind}:${c.id}`;
    if (this.pendingResource.has(key)) return;
    const timer = setTimeout(() => { this.pendingResource.delete(key); run(); }, 1500);
    (timer as any).unref?.();
    this.pendingResource.set(key, timer);
  }

  /** product.updated / inventory.changed / customer.created, routed by the record's OWN store (never by anything the client sent). */
  async fromResource(c: ResourceChange) {
    const r = this.db.repositories as any;
    const bucket = Math.floor(Date.now() / 30_000);
    if (c.kind === 'product') {
      const p: any = await r.productModel.findById(c.id).select('storeId name slug status isDelete').lean();
      if (!p?.storeId) return;
      return this.emit(String(p.storeId), 'product.updated', { product_id: c.id, name: p.name, slug: p.slug, status: p.status, deleted: !!p.isDelete }, `product.updated:${c.id}:${bucket}`);
    }
    if (c.kind === 'variant_stock') {
      const v: any = await r.productVariantModel.findById(c.id).select('productId storeId sku stock committedStock damagedStock inTransitStock expiredStock unlimitedStock').lean();
      if (!v) return;
      let storeId = v.storeId ? String(v.storeId) : null;
      if (!storeId) storeId = String((await r.productModel.findById(v.productId).select('storeId').lean())?.storeId ?? '') || null;
      if (!storeId) return;
      const available = v.unlimitedStock ? null : Math.max(0, (v.stock ?? 0) - (v.committedStock ?? 0) - (v.damagedStock ?? 0) - (v.inTransitStock ?? 0) - (v.expiredStock ?? 0));
      return this.emit(storeId, 'inventory.changed', { variant_id: c.id, product_id: v.productId, sku: v.sku ?? null, on_hand: v.stock ?? 0, committed: v.committedStock ?? 0, available }, `inventory.changed:${c.id}:${bucket}`);
    }
    if (c.kind === 'customer' && c.created) {
      const u: any = await r.userModel.findById(c.id).select('storeId name email phone isGuest').lean();
      if (!u?.storeId || u.isGuest) return;
      return this.emit(String(u.storeId), 'customer.created', { customer_id: c.id, name: u.name ?? null, email: u.email ?? null, phone: u.phone ?? null }, `customer.created:${c.id}`);
    }
  }

  private audit(storeId: string, actor: { id: string; role: string }, action: string, description: string, targetId: string) {
    return this.activity.log({ storeId, category: 'webhooks', action, description, actorId: actor.id, actorRole: actor.role, targetId, targetType: 'webhook' } as any).catch(() => undefined);
  }

  async list(storeId: string) { return { events: WEBHOOK_EVENTS, items: await this.subs.find({ storeId }).sort({ createdAt: -1 }).lean() }; }

  async create(storeId: string, actor: { id: string; role: string }, body: any) {
    const err = validateWebhookUrl(body?.url); if (err) throw new BadRequestException(err);
    const events = validEvents(body?.events); if (!events) throw new BadRequestException('Choose at least one valid event');
    if ((await this.subs.countDocuments({ storeId, appInstallId: null, apiTokenId: null })) >= MAX_SUBSCRIPTIONS) throw new BadRequestException(`At most ${MAX_SUBSCRIPTIONS} webhooks per store`);
    const secret = newSecret();
    const doc = await this.subs.create({ storeId, url: String(body.url).trim(), events, secretEnc: encryptCredential(secret, 'INTEGRATIONS'), secretHint: hint(secret), description: typeof body?.description === 'string' ? body.description.slice(0, 120) : '' });
    void this.audit(storeId, actor, 'webhook_created', `Webhook created for ${events.join(', ')}`, String(doc._id));
    return { id: String(doc._id), secret };
  }

  // ── Webhooks an API token makes for itself (Zapier/Make "instant" triggers: subscribe on Zap on, unsubscribe on Zap off) ──

  private tokenView(s: any) { return { id: String(s._id), url: s.url, events: s.events, enabled: s.enabled, created_at: s.createdAt ? new Date(s.createdAt).toISOString() : null }; }

  async listForToken(token: { id: string; storeId: string }) {
    const rows: any[] = await this.subs.find({ storeId: token.storeId, apiTokenId: token.id }).sort({ createdAt: -1 }).lean();
    return { items: rows.map((s) => this.tokenView(s)) };
  }

  /** Each event needs the matching read permission. The webhook belongs to the token (and to its app install, if any). */
  async createForToken(token: { id: string; storeId: string; scopes: string[]; appInstallId?: string | null }, body: any) {
    const err = validateWebhookUrl(body?.url); if (err) throw new BadRequestException(err);
    const events = validEvents(body?.events); if (!events) throw new BadRequestException(`events must list one or more of: ${WEBHOOK_EVENTS.join(', ')}`);
    const missing = events.filter((e) => !scopeAllows(token.scopes, EVENT_SCOPE[e] as ApiScope));
    if (missing.length) throw new ForbiddenException(`This token can't subscribe to ${missing.join(', ')}: it needs ${[...new Set(missing.map((e) => EVENT_SCOPE[e]))].join(', ')}`);
    if ((await this.subs.countDocuments({ storeId: token.storeId, apiTokenId: token.id })) >= MAX_TOKEN_WEBHOOKS) throw new BadRequestException(`At most ${MAX_TOKEN_WEBHOOKS} webhooks per token`);
    const secret = newSecret();
    const description = typeof body?.description === 'string' && body.description.trim() ? body.description.trim().slice(0, 120) : 'Made through the API';
    const doc: any = await this.subs.create({ storeId: token.storeId, url: String(body.url).trim(), events, secretEnc: encryptCredential(secret, 'INTEGRATIONS'), secretHint: hint(secret), description, apiTokenId: token.id, appInstallId: token.appInstallId ?? null });
    void this.audit(token.storeId, { id: token.id, role: 'api_token' }, 'webhook_created', `Webhook created through the API for ${events.join(', ')}`, String(doc._id));
    return { ...this.tokenView(doc.toObject ? doc.toObject() : doc), secret };
  }

  async removeForToken(token: { id: string; storeId: string }, id: string) {
    const r = await this.subs.deleteOne({ _id: this.oid(id), storeId: token.storeId, apiTokenId: token.id });
    if (!r.deletedCount) throw new NotFoundException('Webhook not found');
    void this.audit(token.storeId, { id: token.id, role: 'api_token' }, 'webhook_deleted', 'Webhook deleted through the API', id);
    return { success: true };
  }

  /** A revoked token's webhooks stop too. */
  async removeAllForToken(tokenId: string) { await this.subs.deleteMany({ apiTokenId: tokenId }); }

  async update(storeId: string, actor: { id: string; role: string }, id: string, body: any) {
    const set: any = {};
    if (body?.url !== undefined) { const e = validateWebhookUrl(body.url); if (e) throw new BadRequestException(e); set.url = String(body.url).trim(); }
    if (body?.events !== undefined) { const ev = validEvents(body.events); if (!ev) throw new BadRequestException('Choose at least one valid event'); set.events = ev; }
    if (typeof body?.enabled === 'boolean') { set.enabled = body.enabled; if (body.enabled) { set.consecutiveFailures = 0; set.disabledReason = null; } }
    const r = await this.subs.findOneAndUpdate({ _id: this.oid(id), storeId }, { $set: set }, { new: true }).lean();
    if (!r) throw new NotFoundException('Webhook not found');
    void this.audit(storeId, actor, 'webhook_updated', 'Webhook updated', id);
    return r;
  }

  async rotate(storeId: string, actor: { id: string; role: string }, id: string) {
    const secret = newSecret();
    const r = await this.subs.findOneAndUpdate({ _id: this.oid(id), storeId }, { $set: { secretEnc: encryptCredential(secret, 'INTEGRATIONS'), secretHint: hint(secret) } }, { new: true }).lean();
    if (!r) throw new NotFoundException('Webhook not found');
    void this.audit(storeId, actor, 'webhook_secret_rotated', 'Webhook secret rotated', id);
    return { secret };
  }

  async remove(storeId: string, actor: { id: string; role: string }, id: string) {
    const r = await this.subs.deleteOne({ _id: this.oid(id), storeId });
    if (!r.deletedCount) throw new NotFoundException('Webhook not found');
    void this.audit(storeId, actor, 'webhook_deleted', 'Webhook deleted', id);
    return { success: true };
  }

  async deliveryLog(storeId: string, id: string, q: { page?: any; limit?: any }) {
    const page = Math.max(1, Number(q.page) || 1); const limit = Math.min(50, Math.max(1, Number(q.limit) || 20));
    const f = { storeId, subscriptionId: id };
    const [items, total] = await Promise.all([this.deliveries.find(f).select('-payload').sort({ _id: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.deliveries.countDocuments(f)]);
    return { items, total, page, limit };
  }

  /** Puts a finished delivery back in the queue (same event id). */
  async redeliver(storeId: string, actor: { id: string; role: string }, deliveryId: string) {
    const d = await this.deliveries.findOneAndUpdate({ _id: this.oid(deliveryId), storeId, status: { $in: ['failed', 'success'] }, inFlight: false }, { $set: { status: 'pending', nextAttemptAt: new Date(), attempts: 0, error: null } }, { new: true }).lean();
    if (!d) throw new NotFoundException('Delivery not found or still being sent');
    void this.audit(storeId, actor, 'webhook_redelivered', `Redelivery of ${d.event}`, String(d.subscriptionId));
    setImmediate(() => void this.attempt(String(d._id)));
    return { success: true };
  }

  private oid(id: string) { if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Not found'); return new Types.ObjectId(id); }

  /** Queues one delivery per matching subscription. `eventKey` makes it happen at most once per subscription. */
  async emit(storeId: string, event: WebhookEvent, data: Record<string, unknown>, eventKey: string) {
    const subs: any[] = await this.subs.find({ storeId, enabled: true, events: event }).select('_id').lean();
    for (const s of subs) {
      const eventId = eventKey;
      const payload = JSON.stringify({ id: eventId, event, created_at: new Date().toISOString(), store_id: storeId, data });
      try {
        const d = await this.deliveries.create({ storeId, subscriptionId: String(s._id), event, eventId, payload, nextAttemptAt: new Date() });
        setImmediate(() => void this.attempt(String(d._id)));
      } catch (e: any) { if (e?.code !== 11000) throw e; }
    }
  }

  async fromOrder(orderId: string) {
    const o: any = await (this.db.repositories as any).orderModel.findById(orderId).select('isPaid orderStatus orderNumber totalAmount currency createdAt importedFrom sellerOrders.storeId sellerOrders.refundedTotal').lean();
    if (!o || o.importedFrom) return; // imported history is not news to a merchant's integrations
    const stores = [...new Set((o.sellerOrders ?? []).map((s: any) => String(s.storeId)))] as string[];
    const data = { order_id: String(orderId), order_number: o.orderNumber ?? null, status: o.orderStatus, paid: !!o.isPaid, total: o.totalAmount, currency: o.currency };
    const events: WebhookEvent[] = [];
    const refundedMinor = Math.round(((o.sellerOrders ?? []).reduce((s: number, so: any) => s + (Number(so.refundedTotal) || 0), 0)) * 100);
    if (o.createdAt && Date.now() - new Date(o.createdAt).getTime() < 10 * 60_000) events.push('order.created');
    if (o.isPaid) events.push('order.paid');
    if (['shipped', 'delivered', 'completed'].includes(o.orderStatus)) events.push('order.fulfilled');
    if (o.orderStatus === 'cancelled') events.push('order.cancelled');
    for (const s of stores) {
      for (const e of events) await this.emit(s, e, data, `${e}:${orderId}`);
      // A refund event per refunded AMOUNT (each partial refund raises the running total), plus the full refund when the order ends refunded.
      if (refundedMinor > 0) await this.emit(s, 'refund.created', { ...data, refunded_total: refundedMinor / 100 }, `refund.created:${orderId}:${refundedMinor}`);
      else if (o.orderStatus === 'refunded') await this.emit(s, 'refund.created', data, `refund.created:${orderId}:full`);
    }
  }

  private async assertPublic(url: string) {
    const host = new URL(url).hostname;
    const addrs = await dns.lookup(host, { all: true });
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('The address resolves to a private network');
  }

  /** One delivery attempt, claimed so two workers never send the same one. */
  async attempt(deliveryId: string) {
    const d: any = await this.deliveries.findOneAndUpdate({ _id: deliveryId, status: 'pending', inFlight: false }, { $set: { inFlight: true, lastAttemptAt: new Date() }, $inc: { attempts: 1 } }, { new: true }).lean();
    if (!d) return;
    let ok = false; let status: number | null = null; let error: string | null = null;
    try {
      const sub: any = await this.subs.findOne({ _id: d.subscriptionId, storeId: d.storeId }).select('+secretEnc url enabled').lean();
      if (!sub || !sub.enabled) throw new Error('Webhook is switched off or deleted');
      const err = validateWebhookUrl(sub.url); if (err) throw new Error(err);
      await this.assertPublic(sub.url);
      const res = await fetch(sub.url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Solvexo-Webhooks/1.0', 'X-Solvexo-Event': d.event, 'X-Solvexo-Delivery': d.eventId, 'X-Solvexo-Signature': signPayload(decryptCredential(sub.secretEnc, 'INTEGRATIONS'), d.payload) },
        body: d.payload,
      });
      status = res.status; ok = res.status >= 200 && res.status < 300;
      if (!ok) error = `The receiver answered HTTP ${res.status}`;
    } catch (e: any) { error = String(e?.message ?? e).slice(0, 200); }
    if (ok) {
      await this.deliveries.updateOne({ _id: d._id }, { $set: { status: 'success', inFlight: false, responseStatus: status, error: null, nextAttemptAt: null } });
      await this.subs.updateOne({ _id: d.subscriptionId }, { $set: { consecutiveFailures: 0 } });
      return;
    }
    const delay = nextDelayMs(d.attempts);
    if (delay !== null) { await this.deliveries.updateOne({ _id: d._id }, { $set: { inFlight: false, responseStatus: status, error, nextAttemptAt: new Date(Date.now() + delay) } }); return; }
    await this.deliveries.updateOne({ _id: d._id }, { $set: { status: 'failed', inFlight: false, responseStatus: status, error, nextAttemptAt: null } });
    const sub: any = await this.subs.findOneAndUpdate({ _id: d.subscriptionId }, { $inc: { consecutiveFailures: 1 } }, { new: true }).lean();
    if (sub && sub.enabled && sub.consecutiveFailures >= AUTO_DISABLE_AFTER) {
      await this.subs.updateOne({ _id: d.subscriptionId, enabled: true }, { $set: { enabled: false, disabledReason: `Switched off after ${AUTO_DISABLE_AFTER} failed deliveries in a row` } });
      void this.audit(d.storeId, { id: 'system', role: 'system' }, 'webhook_auto_disabled', 'Webhook switched off after repeated failures', String(d.subscriptionId));
    }
  }

  async runDue(now = new Date()) {
    await this.deliveries.updateMany({ inFlight: true, lastAttemptAt: { $lt: new Date(now.getTime() - 5 * 60_000) } }, { $set: { inFlight: false } });
    const due: any[] = await this.deliveries.find({ status: 'pending', inFlight: false, nextAttemptAt: { $lte: now } }).select('_id').limit(50).lean();
    for (const d of due) await this.attempt(String(d._id));
    return due.length;
  }

  @Cron('* * * * *')
  async cron() { if (this.redis) await this.redis.withLock('cron-lock:merchant-webhooks', 55_000, async () => { await this.runDue(); }); }
}
