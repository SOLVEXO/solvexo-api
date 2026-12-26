/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { DatabaseService } from '@/database/databaseservice';
import { decryptCredential, encryptCredential } from '@/common/credential-encryption.util';
import { resolveBuyerStoreScope } from '@/common/store-scope.util';
import { MetaCapiEvent, MetaCapiEventDocument } from './meta-capi.schema';
import { TikTokEventsCredentials, TikTokEventsCredentialsDocument } from './tiktok-events.schema';
import { buildTikTokPurchase, buildTikTokRequest, hasTikTokMatchable } from './tiktok-events.util';
import { buyerEmail, loadPurchaseContext } from './purchase-context.util';
import type { PurchaseResult, RequestInfo } from './meta-capi.service';

const ENDPOINT = () => process.env.TIKTOK_EVENTS_URL || 'https://business-api.tiktok.com/open_api/v1.3/event/track/';
const TOKEN_RE = /^[A-Za-z0-9_\-|.]{20,600}$/;
const TEST_CODE_RE = /^[A-Za-z0-9_-]{1,40}$/;
const EVENT_ID_RE = /^[A-Za-z0-9_\-,.:#]{1,200}$/;
/** Delivery rows share one collection with the Meta ones; this name keeps the two apart under the same unique index. */
const EVENT_NAME = 'TikTokPurchase';

export interface TikTokPurchaseReport { orderIds: string[]; eventId: string; sourceUrl: string; ttp?: string; ttclid?: string }

/**
 * TikTok Events API: sends the store's Purchase from OUR server as well as from the browser pixel, so a sale is still counted
 * when an ad blocker stops the pixel. Same rules as the Meta one: only for a visitor who accepted marketing cookies (the browser
 * calls this only where it fires the pixel), only for an order that belongs to the caller, one report per order, customer
 * details hashed, amounts read from the stored order. A failure is logged and shown to the seller, never to the buyer.
 */
@Injectable()
export class TikTokEventsService {
  private readonly logger = new Logger(TikTokEventsService.name);

  constructor(
    private readonly db: DatabaseService,
    @InjectModel(TikTokEventsCredentials.name) private readonly creds: Model<TikTokEventsCredentialsDocument>,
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
    const pixel: any = await this.r.trackingPixelSettingsModel.findOne({ storeId, isDelete: false }).select('tiktokPixelId').lean();
    const since = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    const recent: any[] = await this.events.find({ storeId, event: EVENT_NAME, createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(100).select('status error test createdAt').lean();
    const count = (s: string) => recent.filter(e => e.status === s).length;
    return {
      success: true,
      data: {
        enabled: !!c?.enabled,
        hasToken: !!c?.tokenEnc,
        tokenLast4: c?.tokenLast4 ?? null,
        testEventCode: c?.testEventCode ?? null,
        hasPixelId: !!pixel?.tiktokPixelId,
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
      if (!TOKEN_RE.test(t)) throw new BadRequestException('That does not look like a TikTok access token. Copy the whole token from Events Manager.');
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
    if (set.enabled === true) {
      if (!(set.tokenEnc ?? existing?.tokenEnc)) throw new BadRequestException('Add your TikTok access token first.');
      const pixel: any = await this.r.trackingPixelSettingsModel.findOne({ storeId, isDelete: false }).select('tiktokPixelId').lean();
      if (!pixel?.tiktokPixelId) throw new BadRequestException('Add your TikTok Pixel ID first (Marketing → Tracking Pixels).');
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
  async reportPurchase(user: { userId: string; storeId?: string | null }, storeIdParam: string, body: TikTokPurchaseReport, info: RequestInfo): Promise<PurchaseResult> {
    const storeId = resolveBuyerStoreScope(user.storeId, storeIdParam);
    const orderIds = [...new Set((Array.isArray(body?.orderIds) ? body.orderIds : []).map(String))];
    if (orderIds.length < 1 || orderIds.length > 5 || !orderIds.every(isValidObjectId) || !EVENT_ID_RE.test(String(body?.eventId ?? ''))) return { sent: false, reason: 'bad_request' };

    const c: any = await this.creds.findOne({ storeId }).lean();
    if (!c?.enabled || !c.tokenEnc) return { sent: false, reason: 'off' };
    const pixel: any = await this.r.trackingPixelSettingsModel.findOne({ storeId, isDelete: false }).select('tiktokPixelId').lean();
    if (!pixel?.tiktokPixelId) return { sent: false, reason: 'off' };

    const loaded = await loadPurchaseContext(this.db, user.userId, storeId, orderIds, String(body.sourceUrl ?? ''));
    if (!loaded.ok) return { sent: false, reason: loaded.reason };
    const { buyer, addr, store, sourceUrl, value, currency, items } = loaded.ctx;

    // Claim: a reload or a second call finds the row and stops here.
    const orderKey = [...orderIds].sort().join(',');
    try {
      await this.events.create({ storeId, orderKey, event: EVENT_NAME, status: 'sending', test: !!c.testEventCode });
    } catch (e: any) {
      if (e?.code === 11000) return { sent: false, reason: 'already' };
      throw e;
    }

    try {
      const event = buildTikTokPurchase({
        eventId: String(body.eventId), eventTimeSec: Date.now() / 1000, sourceUrl,
        orderId: loaded.ctx.orderLabel, value, currency, items,
        buyer: {
          email: buyerEmail(buyer),
          phone: addr?.phoneNumber ?? buyer?.phone, name: addr?.recipientName ?? buyer?.name,
          city: addr?.city, zip: addr?.zipCode, country: addr?.country ?? store?.country, externalId: String(user.userId),
        },
        req: { ip: info.ip, userAgent: info.userAgent, ttp: body.ttp, ttclid: body.ttclid },
        storeCountry: store?.country,
      });
      if (!hasTikTokMatchable(event.user as Record<string, unknown>)) { await this.mark(storeId, orderKey, 'failed', 'no customer details to match'); return { sent: false, reason: 'no_customer_data' }; }

      const ok = await this.post(pixel.tiktokPixelId, decryptCredential(c.tokenEnc, 'INTEGRATIONS'), event, c.testEventCode);
      await this.mark(storeId, orderKey, ok.ok ? 'sent' : 'failed', ok.error ?? null);
      return ok.ok ? { sent: true } : { sent: false, reason: 'failed' };
    } catch (e: any) {
      this.logger.warn(`TikTok Events purchase failed for store ${storeId}: ${String(e?.message ?? e).slice(0, 200)}`);
      await this.mark(storeId, orderKey, 'failed', String(e?.message ?? 'error').slice(0, 200)).catch(() => undefined);
      return { sent: false, reason: 'failed' };
    }
  }

  private mark(storeId: string, orderKey: string, status: 'sent' | 'failed', error: string | null) {
    return this.events.updateOne({ storeId, orderKey, event: EVENT_NAME }, { $set: { status, error } });
  }

  /** POST to TikTok. The token goes in the Access-Token header and is never logged. TikTok answers 200 with `code: 0` on success. */
  private async post(pixelCode: string, token: string, event: Record<string, unknown>, testEventCode?: string | null): Promise<{ ok: boolean; error?: string }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const res = await fetch(ENDPOINT(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Access-Token': token },
        body: JSON.stringify(buildTikTokRequest(pixelCode, event, testEventCode)),
        signal: ctrl.signal,
      });
      const j: any = await res.json().catch(() => null);
      if (res.ok && j?.code === 0) return { ok: true };
      return { ok: false, error: String(j?.message ?? `TikTok answered ${res.status}`).slice(0, 200) };
    } catch (e: any) {
      return { ok: false, error: e?.name === 'AbortError' ? 'TikTok did not answer in time' : String(e?.message ?? 'network error').slice(0, 200) };
    } finally { clearTimeout(timer); }
  }
}
