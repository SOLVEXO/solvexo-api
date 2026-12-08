/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { RedisService } from '../redis/redis.service';
import { decryptCredential, encryptCredential } from '../common/credential-encryption.util';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { resolveStoreTimeZone } from '../common/store-timezone.util';
import { zonedLocalToUtc } from './utils/zoned-time.util';
import { signCalendarState, verifyCalendarState } from './utils/google-calendar-state.util';
import { BookingCalendarConnection, BookingCalendarConnectionDocument } from './schemas/booking-calendar-connection.schema';

const SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API = 'https://www.googleapis.com/calendar/v3';
const TIMEOUT_MS = 8000;
const BUSY_CACHE_SECONDS = 60;
const LIVE_STATUSES = ['confirmed'];

export type BusyRange = [number, number];

export interface CalendarStatus {
  configured: boolean; connected: boolean; blockBusy: boolean; createMeet: boolean;
  status: 'active' | 'error' | null; lastError: string | null; connectedAt: string | null; redirectUri: string;
}

/**
 * Two-way link with the seller's Google Calendar (one calendar per store).
 *   Out: a confirmed appointment becomes an event (moved / cancelled with the booking), and a video appointment can get a Meet link.
 *   In : a time that is busy in the calendar is not offered to customers (events made by Solvexo itself are ignored).
 * Everything here FAILS OPEN: a Google outage or a revoked token never blocks a booking, it only marks the connection "needs attention".
 */
@Injectable()
export class BookingGoogleCalendarService {
  private readonly logger = new Logger(BookingGoogleCalendarService.name);
  private readonly tokens = new Map<string, { token: string; exp: number }>();

  constructor(
    private readonly db: DatabaseService,
    @InjectModel(BookingCalendarConnection.name) private readonly model: Model<BookingCalendarConnectionDocument>,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private get bookingModel() { return this.db.repositories.bookingModel; }
  private get storeModel() { return this.db.repositories.storeModel; }

  // ── Setup ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  private get clientId() { return process.env.GOOGLE_OAUTH_CLIENT_ID || ''; }
  private get clientSecret() { return process.env.GOOGLE_OAUTH_CLIENT_SECRET || ''; }
  isConfigured(): boolean { return !!(this.clientId && this.clientSecret); }

  /** The address Google sends the seller back to. It must be listed under "Authorized redirect URIs" of the Google client. */
  redirectUri(): string {
    return `${(process.env.API_PUBLIC_URL || '').replace(/\/+$/, '')}/api/bookings/google-calendar/callback`;
  }

  async status(sellerId: string, storeId: string): Promise<CalendarStatus> {
    await verifyStoreOwnershipOrForbidden(this.storeModel, storeId, sellerId);
    const c: any = await this.model.findOne({ storeId: String(storeId) }).lean();
    return {
      configured: this.isConfigured(), connected: !!c, blockBusy: c?.blockBusy ?? true, createMeet: c?.createMeet ?? true,
      status: c?.status ?? null, lastError: c?.lastError ?? null, connectedAt: c?.connectedAt ? new Date(c.connectedAt).toISOString() : null,
      redirectUri: this.redirectUri(),
    };
  }

  async authUrl(sellerId: string, storeId: string): Promise<{ url: string }> {
    await verifyStoreOwnershipOrForbidden(this.storeModel, storeId, sellerId);
    if (!this.isConfigured()) throw new BadRequestException('Google Calendar is not switched on for this platform yet.');
    const params = new URLSearchParams({
      client_id: this.clientId, redirect_uri: this.redirectUri(), response_type: 'code', scope: SCOPE,
      access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state: signCalendarState(storeId, sellerId),
    });
    return { url: `${AUTH_URL}?${params.toString()}` };
  }

  /** Google sends the seller back here with a one-time code. Returns the store to send the seller back to. */
  async handleCallback(code: string, state: string): Promise<{ storeId: string | null; ok: boolean; reason?: string }> {
    const who = verifyCalendarState(state);
    if (!who) return { storeId: null, ok: false, reason: 'expired' };
    try {
      await verifyStoreOwnershipOrForbidden(this.storeModel, who.storeId, who.sellerId);
      if (!code) return { storeId: who.storeId, ok: false, reason: 'denied' };
      const tok = await this.postForm(TOKEN_URL, { code, client_id: this.clientId, client_secret: this.clientSecret, redirect_uri: this.redirectUri(), grant_type: 'authorization_code' });
      if (!tok?.refresh_token) return { storeId: who.storeId, ok: false, reason: 'no_refresh' };
      if (typeof tok.scope === 'string' && !tok.scope.split(' ').includes(SCOPE)) return { storeId: who.storeId, ok: false, reason: 'scope' };
      await this.model.findOneAndUpdate(
        { storeId: who.storeId },
        { $set: { sellerId: who.sellerId, refreshTokenEnc: encryptCredential(String(tok.refresh_token), 'INTEGRATIONS'), status: 'active', lastError: null, connectedAt: new Date() }, $setOnInsert: { blockBusy: true, createMeet: true, calendarId: 'primary' } },
        { upsert: true, new: true },
      );
      this.tokens.delete(who.storeId);
      return { storeId: who.storeId, ok: true };
    } catch (e: any) {
      this.logger.warn(`Google Calendar connect failed: ${e?.message}`);
      return { storeId: who.storeId, ok: false, reason: 'failed' };
    }
  }

  async updateSettings(sellerId: string, storeId: string, body: { blockBusy?: boolean; createMeet?: boolean }) {
    await verifyStoreOwnershipOrForbidden(this.storeModel, storeId, sellerId);
    const set: any = {};
    if (body?.blockBusy !== undefined) { if (typeof body.blockBusy !== 'boolean') throw new BadRequestException('blockBusy must be true or false'); set.blockBusy = body.blockBusy; }
    if (body?.createMeet !== undefined) { if (typeof body.createMeet !== 'boolean') throw new BadRequestException('createMeet must be true or false'); set.createMeet = body.createMeet; }
    const row = await this.model.findOneAndUpdate({ storeId: String(storeId) }, { $set: set }, { new: true });
    if (!row) throw new BadRequestException('Connect Google Calendar first.');
    await this.redis?.del(this.busyKeyPrefix(storeId)).catch(() => undefined);
    return this.status(sellerId, storeId);
  }

  async disconnect(sellerId: string, storeId: string) {
    await verifyStoreOwnershipOrForbidden(this.storeModel, storeId, sellerId);
    const c: any = await this.model.findOne({ storeId: String(storeId) }).select('+refreshTokenEnc');
    if (c) {
      try { await this.postForm(`${REVOKE_URL}`, { token: decryptCredential(c.refreshTokenEnc, 'INTEGRATIONS') }); } catch { /* the link is removed here either way */ }
      await this.model.deleteOne({ storeId: String(storeId) });
      this.tokens.delete(String(storeId));
    }
    return { success: true, message: 'Google Calendar disconnected' };
  }

  // ── Out: bookings become events ───────────────────────────────────────────────────────────────────────────────────
  /**
   * Makes the Google event match the booking: created when it is confirmed, moved when it moves, removed when it is no longer live.
   * Sets `booking.meetingLink` (and saves it) when a Meet link was created. Never throws.
   */
  async syncBooking(booking: any, service?: { name?: string } | null): Promise<void> {
    try {
      const conn = await this.connection(String(booking.storeId));
      if (!conn) return;
      if (!LIVE_STATUSES.includes(String(booking.status))) { await this.removeBooking(booking); return; }
      const store: any = await this.storeModel.findById(booking.storeId).select('timezone country name').lean();
      const tz = resolveStoreTimeZone(store);
      const token = await this.accessToken(conn);
      const body = this.eventBody(booking, service, store, tz);
      const wantMeet = conn.createMeet && booking.locationType === 'virtual' && !booking.meetingLink;
      const base = `${API}/calendars/${encodeURIComponent(conn.calendarId || 'primary')}/events`;
      let res: any = null;
      if (booking.googleEventId) {
        res = await this.callGoogle('PATCH', `${base}/${encodeURIComponent(booking.googleEventId)}?sendUpdates=none`, token, body, true);
        if (res?.__gone) res = null; // the seller deleted it in Google: make a new one
      }
      if (!res) {
        const payload = wantMeet ? { ...body, conferenceData: { createRequest: { requestId: `sx-${String(booking._id)}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } } } : body;
        res = await this.callGoogle('POST', `${base}?sendUpdates=none${wantMeet ? '&conferenceDataVersion=1' : ''}`, token, payload);
      }
      const set: any = {};
      if (res?.id && res.id !== booking.googleEventId) { set.googleEventId = res.id; booking.googleEventId = res.id; }
      const meet = res?.hangoutLink || res?.conferenceData?.entryPoints?.find((e: any) => e?.entryPointType === 'video')?.uri;
      if (wantMeet && typeof meet === 'string' && /^https:\/\//.test(meet)) { set.meetingLink = meet; booking.meetingLink = meet; }
      if (Object.keys(set).length) await this.bookingModel.updateOne({ _id: booking._id }, { $set: set });
      await this.markOk(String(booking.storeId));
    } catch (e: any) {
      await this.markFailed(String(booking.storeId), e);
    }
  }

  /** Deletes the Google event of a booking that was cancelled. A missing event is fine. Never throws. */
  async removeBooking(booking: any): Promise<void> {
    try {
      if (!booking?.googleEventId) return;
      const conn = await this.connection(String(booking.storeId));
      if (!conn) return;
      const token = await this.accessToken(conn);
      await this.callGoogle('DELETE', `${API}/calendars/${encodeURIComponent(conn.calendarId || 'primary')}/events/${encodeURIComponent(booking.googleEventId)}?sendUpdates=none`, token, undefined, true);
      await this.bookingModel.updateOne({ _id: booking._id }, { $set: { googleEventId: null } });
      booking.googleEventId = null;
      await this.markOk(String(booking.storeId));
    } catch (e: any) {
      await this.markFailed(String(booking.storeId), e);
    }
  }

  private eventBody(b: any, service: { name?: string } | null | undefined, store: any, tz: string) {
    const dateStr = new Date(b.date).toISOString().slice(0, 10);
    const start = zonedLocalToUtc(dateStr, b.startTime, tz);
    let end = zonedLocalToUtc(dateStr, b.endTime || b.startTime, tz);
    if (end.getTime() <= start.getTime()) end = new Date(end.getTime() + 86_400_000);
    const who = [b.customerName, b.customerPhone, b.customerEmail].filter(Boolean).join(' · ');
    const place = b.locationType === 'customer_address' ? [b.serviceAddress?.addressLine1, b.serviceAddress?.city].filter(Boolean).join(', ') : b.locationType === 'in_person' ? String(store?.name ?? '') : '';
    return {
      summary: `${service?.name ?? 'Appointment'}${b.customerName ? ` — ${b.customerName}` : ''}`.slice(0, 200),
      description: [who && `Client: ${who}`, b.buyerNote && `Note: ${String(b.buyerNote).slice(0, 500)}`, 'Booked through Solvexo.'].filter(Boolean).join('\n'),
      ...(place ? { location: place.slice(0, 300) } : {}),
      start: { dateTime: start.toISOString(), timeZone: tz },
      end: { dateTime: end.toISOString(), timeZone: tz },
      extendedProperties: { private: { solvexoBookingId: String(b._id), solvexoStoreId: String(b.storeId) } },
    };
  }

  // ── In: busy times block slots ────────────────────────────────────────────────────────────────────────────────────
  /** Busy periods of the store's calendar on one local day, as [startMs, endMs]. Events Solvexo made, and "free" events, do not count. */
  async busyRanges(storeId: string, dateStr: string, tz: string): Promise<BusyRange[]> {
    try {
      const conn = await this.connection(String(storeId));
      if (!conn || !conn.blockBusy || conn.status === 'error') return [];
      const key = `${this.busyKeyPrefix(storeId)}:${dateStr}`;
      const cached = await this.redis?.get(key).catch(() => null);
      if (cached) { try { return JSON.parse(cached) as BusyRange[]; } catch { /* fall through */ } }
      const from = zonedLocalToUtc(dateStr, '00:00', tz);
      const to = new Date(from.getTime() + 86_400_000);
      const token = await this.accessToken(conn);
      const qs = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', maxResults: '250', fields: 'items(status,transparency,start,end,extendedProperties/private)' });
      const res: any = await this.callGoogle('GET', `${API}/calendars/${encodeURIComponent(conn.calendarId || 'primary')}/events?${qs.toString()}`, token);
      const out: BusyRange[] = [];
      for (const ev of res?.items ?? []) {
        if (ev.status === 'cancelled' || ev.transparency === 'transparent') continue;
        if (ev.extendedProperties?.private?.solvexoBookingId) continue; // our own booking: the slot engine already knows it
        const s = ev.start?.dateTime ? Date.parse(ev.start.dateTime) : ev.start?.date ? zonedLocalToUtc(ev.start.date, '00:00', tz).getTime() : NaN;
        const e = ev.end?.dateTime ? Date.parse(ev.end.dateTime) : ev.end?.date ? zonedLocalToUtc(ev.end.date, '00:00', tz).getTime() : NaN;
        if (Number.isFinite(s) && Number.isFinite(e) && e > s) out.push([s, e]);
      }
      await this.redis?.set(key, JSON.stringify(out), BUSY_CACHE_SECONDS).catch(() => undefined);
      return out;
    } catch (e: any) {
      await this.markFailed(String(storeId), e, !!e?.auth); // a failed read is logged, but it must not close the shop
      return [];
    }
  }

  private busyKeyPrefix(storeId: string) { return `bkgcal:busy:${storeId}`; }

  // ── Plumbing ──────────────────────────────────────────────────────────────────────────────────────────────────────
  private async connection(storeId: string): Promise<any | null> {
    return this.model.findOne({ storeId: String(storeId) }).select('+refreshTokenEnc').lean();
  }

  private async accessToken(conn: any): Promise<string> {
    const hit = this.tokens.get(String(conn.storeId));
    if (hit && hit.exp > Date.now() + 30_000) return hit.token;
    const refresh = decryptCredential(conn.refreshTokenEnc, 'INTEGRATIONS');
    const r = await this.postForm(TOKEN_URL, { client_id: this.clientId, client_secret: this.clientSecret, refresh_token: refresh, grant_type: 'refresh_token' });
    if (!r?.access_token) throw Object.assign(new Error('no access token'), { auth: true });
    this.tokens.set(String(conn.storeId), { token: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3000) * 1000 });
    return r.access_token;
  }

  private async fetchJson(url: string, init: any): Promise<{ status: number; json: any }> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await (globalThis as any).fetch(url, { ...init, signal: ctl.signal });
      let json: any = null;
      try { json = await res.json(); } catch { json = null; }
      return { status: res.status, json };
    } finally { clearTimeout(timer); }
  }

  private async postForm(url: string, form: Record<string, string>): Promise<any> {
    const { status, json } = await this.fetchJson(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
    if (status >= 400) throw Object.assign(new Error(json?.error_description || json?.error || `Google answered ${status}`), { auth: json?.error === 'invalid_grant' || json?.error === 'invalid_client' });
    return json;
  }

  /** `tolerateGone`: a 404/410 answers `{__gone:true}` instead of an error (event already deleted in Google). */
  private async callGoogle(method: string, url: string, token: string, body?: unknown, tolerateGone = false): Promise<any> {
    const { status, json } = await this.fetchJson(url, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (tolerateGone && (status === 404 || status === 410)) return { __gone: true };
    if (status === 401 || status === 403) throw Object.assign(new Error(json?.error?.message || 'Google refused the request'), { auth: status === 401 });
    if (status >= 400) throw new Error(json?.error?.message || `Google answered ${status}`);
    return json ?? {};
  }

  private async markOk(storeId: string) {
    await this.model.updateOne({ storeId }, { $set: { status: 'active', lastError: null, lastSyncAt: new Date() } }).catch(() => undefined);
  }

  /** Remembers why it failed. Only a revoked / invalid login flips the connection to "needs attention" (the seller must connect again). */
  private async markFailed(storeId: string, e: any, record = true) {
    this.logger.warn(`Google Calendar (${storeId}): ${e?.message}`);
    if (!record) return;
    this.tokens.delete(storeId);
    const set: any = { lastError: String(e?.message ?? 'Google Calendar sync failed').slice(0, 200) };
    if (e?.auth) { set.status = 'error'; set.lastError = 'Google no longer lets Solvexo use your calendar. Connect it again.'; }
    await this.model.updateOne({ storeId }, { $set: set }).catch(() => undefined);
  }
}
