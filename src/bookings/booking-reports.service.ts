/* eslint-disable prettier/prettier */
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { resolveStoreTimeZone } from '../common/store-timezone.util';
import { API_PUBLIC_ORIGIN } from '../common/api-origin';
import { signIcalToken, verifyIcalToken } from '../common/booking-manage-token.util';
import { BookingClientsService } from './booking-clients.service';
import { BookingSlotsService } from './booking-slots.service';
import { Optional } from '@nestjs/common';

const DAY = 86_400_000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** Business numbers for the owner, and the calendar feed other calendar apps subscribe to. */
@Injectable()
export class BookingReportsService {
  constructor(private readonly db: DatabaseService, @Optional() private readonly slots?: BookingSlotsService) {}

  private get bookingModel() { return this.db.repositories.bookingModel; }

  async report(sellerId: string, storeId: string, query: { from?: string; to?: string }) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(query.to ?? '')) ? String(query.to) : isoDay(new Date());
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(query.from ?? '')) ? String(query.from) : isoDay(new Date(Date.now() - 29 * DAY));
    const rows: any[] = await this.bookingModel.find({ storeId, date: { $gte: new Date(`${from}T00:00:00.000Z`), $lte: new Date(`${to}T23:59:59.999Z`) } })
      .limit(20000).select('serviceId providerId buyerId clientKey customerEmail customerPhone date startTime status price amountPaid balanceDue partySize tipAmount').lean();

    const status: Record<string, number> = {};
    const bySvc = new Map<string, { count: number; revenue: number; noShows: number }>();
    const byProv = new Map<string, { count: number; revenue: number; completedValue: number; tips: number }>();
    const weekday = Array.from({ length: 7 }, () => 0);
    const hour = Array.from({ length: 24 }, () => 0);
    const clients = new Map<string, number>();
    let collected = 0; let outstanding = 0; let held = 0;
    const now = Date.now();
    for (const b of rows) {
      status[b.status] = (status[b.status] ?? 0) + 1;
      const real = ['confirmed', 'completed', 'no_show'].includes(b.status);
      if (!real) continue;
      const paid = Number(b.amountPaid) || 0;
      collected += paid; outstanding += Number(b.balanceDue) || 0;
      held += 1;
      const s = bySvc.get(b.serviceId) ?? { count: 0, revenue: 0, noShows: 0 };
      s.count += 1; s.revenue += paid; if (b.status === 'no_show') s.noShows += 1; bySvc.set(b.serviceId, s);
      if (b.providerId) {
        const p = byProv.get(b.providerId) ?? { count: 0, revenue: 0, completedValue: 0, tips: 0 };
        p.count += 1; p.revenue += paid;
        // Commission is earned on the price of a visit that really took place; tips are what the customer gave on top.
        if (b.status === 'completed') { p.completedValue += Number(b.price) || 0; p.tips += Number(b.tipAmount) || 0; }
        byProv.set(b.providerId, p);
      }
      weekday[new Date(b.date).getUTCDay()] += 1;
      hour[Math.min(23, parseInt(String(b.startTime).slice(0, 2), 10) || 0)] += 1;
      const key = BookingClientsService.keyOf(b);
      clients.set(key, (clients.get(key) ?? 0) + 1);
    }
    const noShows = status.no_show ?? 0;
    const finished = (status.completed ?? 0) + noShows + rows.filter((b) => b.status === 'confirmed' && new Date(b.date).getTime() < now).length;
    const cancelled = (status.cancelled_by_buyer ?? 0) + (status.cancelled_by_seller ?? 0);
    const services: any[] = await this.db.repositories.bookableServiceModel.find({ _id: { $in: [...bySvc.keys()] } }).select('name').lean();
    const sName = Object.fromEntries(services.map((s) => [String(s._id), s.name]));
    const provNames = this.slots ? await this.slots.providerNames([...byProv.keys()]) : {};
    const provPct = this.slots ? await this.slots.providerCommissions([...byProv.keys()]) : {};
    const round = (n: number) => Math.round(n * 100) / 100;
    return {
      success: true,
      data: {
        from, to,
        totals: {
          bookings: held, collected: round(collected), outstanding: round(outstanding), cancelled, noShows,
          noShowRate: finished ? round((noShows / finished) * 100) : 0,
          cancellationRate: rows.length ? round((cancelled / rows.length) * 100) : 0,
          newClients: [...clients.values()].filter((n) => n === 1).length,
          returningClients: [...clients.values()].filter((n) => n > 1).length,
        },
        byStatus: status,
        byService: [...bySvc.entries()].map(([id, v]) => ({ id, name: sName[id] ?? 'Deleted service', ...v, revenue: round(v.revenue) })).sort((a, b) => b.count - a.count),
        byProvider: [...byProv.entries()].map(([id, v]) => ({
          id, name: provNames[id] ?? 'Removed', count: v.count, revenue: round(v.revenue),
          commissionPercent: provPct[id] ?? 0, completedValue: round(v.completedValue), commission: round((v.completedValue * (provPct[id] ?? 0)) / 100), tips: round(v.tips),
        })).sort((a, b) => b.count - a.count),
        byWeekday: weekday,
        byHour: hour,
      },
    };
  }

  // ── Calendar feed (subscribe in Google / Apple / Outlook calendar) ─────────

  async feedLink(sellerId: string, storeId: string, providerId?: string) {
    await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    return { success: true, data: { url: `${API_PUBLIC_ORIGIN}/api/bookings/feed/${signIcalToken(storeId, providerId || '')}.ics` } };
  }

  async feed(token: string): Promise<string | null> {
    const t = verifyIcalToken(token.replace(/\.ics$/i, ''));
    if (!t) return null;
    const store: any = await this.db.repositories.storeModel.findById(t.storeId).select('name timezone country').lean();
    if (!store) return null;
    const tz = resolveStoreTimeZone(store);
    const from = new Date(Date.now() - 14 * DAY);
    const to = new Date(Date.now() + 180 * DAY);
    const rows: any[] = await this.bookingModel.find({ storeId: t.storeId, ...(t.providerId ? { providerId: t.providerId } : {}), status: { $in: ['pending_payment', 'confirmed'] }, date: { $gte: from, $lte: to } }).limit(2000).lean();
    const services: any[] = await this.db.repositories.bookableServiceModel.find({ _id: { $in: [...new Set(rows.map((r) => r.serviceId))] } }).select('name').lean();
    const names = Object.fromEntries(services.map((s) => [String(s._id), s.name]));
    const users = await this.userNames(rows);
    const esc = (v: string) => v.split('\\').join('\\\\').split(';').join('\\;').split(',').join('\\,').split(/\r?\n/).join('\\n');
    const stamp = (d: string, h: string) => `${d.replace(/-/g, '')}T${h.replace(':', '')}00`;
    const now = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Solvexo//Appointments//EN', 'CALSCALE:GREGORIAN', `X-WR-CALNAME:${esc(`${store.name} appointments`)}`, `X-WR-TIMEZONE:${tz}`];
    for (const b of rows) {
      const day = isoDay(new Date(b.date));
      const client = b.customerName || users[b.buyerId] || 'Client';
      const detail = [`Client: ${client}`, b.customerPhone ? `Phone: ${b.customerPhone}` : '', b.buyerNote ? `Note: ${b.buyerNote}` : '', ...(b.answers ?? []).map((a: any) => `${a.label}: ${a.answer}`)].filter(Boolean).join('\n');
      lines.push('BEGIN:VEVENT', `UID:${b._id}@solvexo`, `DTSTAMP:${now}`, `DTSTART;TZID=${tz}:${stamp(day, b.startTime)}`, `DTEND;TZID=${tz}:${stamp(day, b.endTime)}`,
        `SUMMARY:${esc(`${names[b.serviceId] ?? 'Appointment'} · ${client}`)}`, `DESCRIPTION:${esc(detail)}`, 'END:VEVENT');
    }
    lines.push('END:VCALENDAR');
    return lines.join('\r\n');
  }

  private async userNames(rows: any[]): Promise<Record<string, string>> {
    const ids = [...new Set(rows.map((r) => String(r.buyerId)).filter((id) => /^[a-f0-9]{24}$/i.test(id)))];
    if (!ids.length) return {};
    const users: any[] = await this.db.repositories.userModel.find({ _id: { $in: ids } }).select('name').lean();
    return Object.fromEntries(users.map((u) => [String(u._id), u.name ?? '']));
  }
}
