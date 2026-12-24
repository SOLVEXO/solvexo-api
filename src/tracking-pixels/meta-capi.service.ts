/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { DatabaseService } from '@/database/databaseservice';
import { decryptCredential, encryptCredential } from '@/common/credential-encryption.util';
import { computeOrderDocumentTotals } from '@/order-documents/order-totals.util';
import { resolveBuyerStoreScope } from '@/common/store-scope.util';
import { storeSeoHosts } from '@/seo/services/seo-url-safety.util';
import { MetaCapiCredentials, MetaCapiCredentialsDocument, MetaCapiEvent, MetaCapiEventDocument } from './meta-capi.schema';
import { buildPurchaseEvent, buildUserData, hasMatchableUserData, safeSourceUrl } from './meta-capi.util';

/** Meta's docs show v27.0 in their live example; override with META_GRAPH_VERSION if Meta retires it. */
const GRAPH_VERSION = () => process.env.META_GRAPH_VERSION || 'v27.0';
/** A purchase is reported only while it is fresh: the buyer's browser fires this right after paying. */
const MAX_ORDER_AGE_MS = 60 * 60 * 1000;
const PLATFORM_APEX = 'solvexo.store';
const TOKEN_RE = /^[A-Za-z0-9_\-|.]{20,600}$/;
const TEST_CODE_RE = /^[A-Za-z0-9_-]{1,40}$/;
const EVENT_ID_RE = /^[A-Za-z0-9_\-,.:#]{1,200}$/;

export interface PurchaseReport { orderIds: string[]; eventId: string; sourceUrl: string; fbp?: string; fbc?: string }
export interface RequestInfo { ip?: string | null; userAgent?: string | null }
export type PurchaseResult = { sent: boolean; reason?: 'off' | 'not_found' | 'too_old' | 'already' | 'bad_request' | 'no_customer_data' | 'failed' };

/**
 * Meta Conversions API: sends the store's Purchase from OUR server, as well as from the browser pixel, so a sale is still
 * counted when an ad blocker stops the pixel. Same flow as Shopify's Facebook channel:
 *  - only runs for a visitor who accepted marketing cookies (the browser calls this route only from the same place that
 *    fires the pixel, which itself loads only after marketing consent), and only for an order that belongs to the caller;
 *  - the browser pixel sends the same event id, so Meta counts the sale once;
 *  - customer details are SHA-256 hashed before they leave Solvexo; the amounts come from the stored order, never from the browser.
 */
@Injectable()
export class MetaCapiService {
  private readonly logger = new Logger(MetaCapiService.name);

  constructor(
    private readonly db: DatabaseService,
    @InjectModel(MetaCapiCredentials.name) private readonly creds: Model<MetaCapiCredentialsDocument>,
    @InjectModel(MetaCapiEvent.name) private readonly events: Model<MetaCapiEventDocument>,
  ) {}

  private get r() { return this.db.repositories; }

  private async assertOwner(storeId: string, sellerId: string) {
    const store = await this.r.storeModel.findOne({ _id: storeId, sellerId, isDelete: false }).select('_id').lean();
    if (!store) throw new ForbiddenException('Store not found or unauthorized');
  }

  // ── Seller: status and settings (the token itself is never returned) ───────────────────────────
  async getStatus(sellerId: string, storeId: string) {
    await this.assertOwner(storeId, sellerId);
    const c: any = await this.creds.findOne({ storeId }).lean();
    const pixel: any = await this.r.trackingPixelSettingsModel.findOne({ storeId, isDelete: false }).select('facebookPixelId').lean();
    const since = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    const recent: any[] = await this.events.find({ storeId, createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(100).select('status error test createdAt').lean();
    const count = (s: string) => recent.filter(e => e.status === s).length;
    return {
      success: true,
      data: {
        enabled: !!c?.enabled,
        hasToken: !!c?.tokenEnc,
        tokenLast4: c?.tokenLast4 ?? null,
        testEventCode: c?.testEventCode ?? null,
        hasPixelId: !!pixel?.facebookPixelId,
        last7Days: { sent: count('sent'), failed: count('failed') },
        lastError: recent.find(e => e.status === 'failed')?.error ?? null,
      },
    };
  }

  async saveSettings(sellerId: string, storeId: string, dto: { accessToken?: string; testEventCode?: string; enabled?: boolean }) {
    await this.assertOwner(storeId, sellerId);
    const set: Record<string, unknown> = {};
    if (typeof dto.accessToken === 'string' && dto.accessToken.trim()) {
      const t = dto.accessToken.trim();
      if (!TOKEN_RE.test(t)) throw new BadRequestException('That does not look like a Meta access token. Copy the whole token from Events Manager.');
      set.tokenEnc = encryptCredential(t, 'INTEGRATIONS');
      set.tokenLast4 = t.slice(-4);
    }
    if (dto.testEventCode !== undefined) {
      const code = String(dto.testEventCode).trim();
      if (code && !TEST_CODE_RE.test(code)) throw new BadRequestException('The test event code can only have letters, numbers, - and _.');
      set.testEventCode = code || null;
    }
    if (typeof dto.enabled === 'boolean') set.enabled = dto.enabled;
    const existing: any = await this.creds.findOne({ storeId }).lean();
    const willHaveToken = !!(set.tokenEnc ?? existing?.tokenEnc);
    if (set.enabled === true) {
      if (!willHaveToken) throw new BadRequestException('Add your Meta access token first.');
      const pixel: any = await this.r.trackingPixelSettingsModel.findOne({ storeId, isDelete: false }).select('facebookPixelId').lean();
      if (!pixel?.facebookPixelId) throw new BadRequestException('Add your Meta pixel ID first (Marketing → Tracking Pixels).');
    }
    await this.creds.updateOne({ storeId }, { $set: set, $setOnInsert: { storeId } }, { upsert: true });
    return this.getStatus(sellerId, storeId);
  }

  async clear(sellerId: string, storeId: string) {
    await this.assertOwner(storeId, sellerId);
    await this.creds.deleteOne({ storeId });
    return this.getStatus(sellerId, storeId);
  }

  /** Public flag for the storefront: is the server side on for this store? (No secret in it.) */
  async isEnabled(storeId: string): Promise<boolean> {
    const c: any = await this.creds.findOne({ storeId }).select('enabled tokenEnc').lean();
    return !!(c?.enabled && c?.tokenEnc);
  }

  // ── Buyer: report the purchase ───────────────────────────────────────────────────────────────
  async reportPurchase(user: { userId: string; storeId?: string | null }, storeIdParam: string, body: PurchaseReport, info: RequestInfo): Promise<PurchaseResult> {
    const storeId = resolveBuyerStoreScope(user.storeId, storeIdParam);
    const orderIds = [...new Set((Array.isArray(body?.orderIds) ? body.orderIds : []).map(String))];
    if (orderIds.length < 1 || orderIds.length > 5 || !orderIds.every(isValidObjectId) || !EVENT_ID_RE.test(String(body?.eventId ?? ''))) return { sent: false, reason: 'bad_request' };

    const c: any = await this.creds.findOne({ storeId }).lean();
    if (!c?.enabled || !c.tokenEnc) return { sent: false, reason: 'off' };
    const pixel: any = await this.r.trackingPixelSettingsModel.findOne({ storeId, isDelete: false }).select('facebookPixelId').lean();
    if (!pixel?.facebookPixelId) return { sent: false, reason: 'off' };

    // Only the caller's own orders that contain this store.
    const orders: any[] = await this.r.orderModel.find({ _id: { $in: orderIds }, userId: String(user.userId), isDelete: { $ne: true } }).lean();
    const mine = orders.filter(o => (o.sellerOrders ?? []).some((so: any) => String(so.storeId) === storeId));
    if (mine.length !== orderIds.length) return { sent: false, reason: 'not_found' };
    if (Date.now() - Math.min(...mine.map(o => new Date(o.createdAt).getTime())) > MAX_ORDER_AGE_MS) return { sent: false, reason: 'too_old' };

    // Check the page address before claiming, so a wrong address can never use up the one allowed report for this order.
    const store: any = await this.r.storeModel.findOne({ _id: storeId, isDelete: false }).select('slug country').lean();
    const hosts = [...(await storeSeoHosts(this.db, storeId))];
    if (store?.slug) hosts.push(`${String(store.slug).toLowerCase()}.${PLATFORM_APEX}`);
    const sourceUrl = safeSourceUrl(body.sourceUrl, hosts);
    if (!sourceUrl) return { sent: false, reason: 'bad_request' };

    // Claim: a reload or a second call finds the row and stops here.
    const orderKey = [...orderIds].sort().join(',');
    try {
      await this.events.create({ storeId, orderKey, event: 'Purchase', status: 'sending', test: !!c.testEventCode });
    } catch (e: any) {
      if (e?.code === 11000) return { sent: false, reason: 'already' };
      throw e;
    }

    try {
      const buyerUser: any = await this.r.userModel.findById(user.userId).select('email contactEmail isGuest phone name').lean();
      const first = mine[0];
      const addr = first.shippingAddress ?? null;
      let value = 0; let currency = String(first.currency ?? 'USD');
      const items: { id: string; quantity: number; price: number }[] = [];
      for (const o of mine) {
        const so = (o.sellerOrders ?? []).find((s: any) => String(s.storeId) === storeId);
        const t = computeOrderDocumentTotals(o, so);
        value += t.total; currency = t.currency || currency;
        for (const it of so?.items ?? []) if (it?.status !== 'cancelled' && it?.productId) items.push({ id: String(it.variantId || it.productId), quantity: Number(it.quantity) || 0, price: Number(it.price) || 0 });
      }
      const event = buildPurchaseEvent({
        eventId: String(body.eventId), eventTimeSec: Date.now() / 1000, sourceUrl,
        orderId: mine.map(o => o.orderNumber || String(o._id)).join(','), value, currency, items,
        buyer: {
          email: buyerUser?.isGuest ? buyerUser?.contactEmail : buyerUser?.email,
          phone: addr?.phoneNumber ?? buyerUser?.phone, name: addr?.recipientName ?? buyerUser?.name,
          city: addr?.city, zip: addr?.zipCode, country: addr?.country ?? store?.country, externalId: String(user.userId),
        },
        req: { ip: info.ip, userAgent: info.userAgent, fbp: body.fbp, fbc: body.fbc },
        storeCountry: store?.country,
      });
      if (!hasMatchableUserData(event.user_data as Record<string, unknown>)) { await this.mark(storeId, orderKey, 'failed', 'no customer details to match'); return { sent: false, reason: 'no_customer_data' }; }

      const ok = await this.post(pixel.facebookPixelId, decryptCredential(c.tokenEnc, 'INTEGRATIONS'), event, c.testEventCode);
      await this.mark(storeId, orderKey, ok.ok ? 'sent' : 'failed', ok.error ?? null);
      return ok.ok ? { sent: true } : { sent: false, reason: 'failed' };
    } catch (e: any) {
      this.logger.warn(`Meta CAPI purchase failed for store ${storeId}: ${String(e?.message ?? e).slice(0, 200)}`);
      await this.mark(storeId, orderKey, 'failed', String(e?.message ?? 'error').slice(0, 200)).catch(() => undefined);
      return { sent: false, reason: 'failed' };
    }
  }

  private mark(storeId: string, orderKey: string, status: 'sent' | 'failed', error: string | null) {
    return this.events.updateOne({ storeId, orderKey, event: 'Purchase' }, { $set: { status, error } });
  }

  /** POST to Meta, the way their docs show it (access_token query parameter). The URL is never logged here. */
  private async post(pixelId: string, token: string, event: Record<string, unknown>, testEventCode?: string | null): Promise<{ ok: boolean; error?: string }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION()}/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: [event], ...(testEventCode ? { test_event_code: testEventCode } : {}) }),
        signal: ctrl.signal,
      });
      if (res.ok) return { ok: true };
      const j: any = await res.json().catch(() => null);
      return { ok: false, error: String(j?.error?.message ?? `Meta answered ${res.status}`).slice(0, 200) };
    } catch (e: any) {
      return { ok: false, error: e?.name === 'AbortError' ? 'Meta did not answer in time' : String(e?.message ?? 'network error').slice(0, 200) };
    } finally { clearTimeout(timer); }
  }
}
