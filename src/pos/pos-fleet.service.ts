/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '@/database/databaseservice';
import { PosReleaseNote, PosReleaseNoteDocument } from './schemas/pos-release-note.schema';

const ONLINE_MS = 10 * 60_000;
const str = (v: any, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const coarse = (v: any) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null); // 2 decimals ≈ 1 km

/** Compares dotted versions ("1.0.10" > "1.0.9"); non-numeric parts count as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = String(a).split(/[.+-]/).map((x) => parseInt(x, 10) || 0), pb = String(b).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] ?? 0) - (pb[i] ?? 0); if (d) return d < 0 ? -1 : 1; }
  return 0;
}

/**
 * L12 — fleet view for the admin dashboard: one row per till with app version, last seen, who signed in, queue size and (if the till shared it) a
 * coarse location; remote sign-out; and the "What's new" list the tills show after an update. Revoking a device already exists (`devices/:storeId/:id/revoke`).
 */
@Injectable()
export class PosFleetService {
  constructor(private readonly db: DatabaseService, @InjectModel(PosReleaseNote.name) private readonly notes: Model<PosReleaseNoteDocument>) {}
  private get r(): any { return this.db.repositories; }

  /** The till reports itself. The answer tells it whether the owner asked for a remote sign-out (once). */
  async heartbeat(req: any, body: any) {
    const d = req?.user?.posDevice;
    if (!d) throw new ForbiddenException('Only a registered device can send a heartbeat');
    const q = typeof body?.queueSize === 'number' && body.queueSize >= 0 ? Math.min(1_000_000, Math.floor(body.queueSize)) : null;
    const set: any = { heartbeatAt: new Date(), lastSeenAt: new Date(), appVersion: str(body?.appVersion, 20), appBuild: str(body?.appBuild, 20), osVersion: str(body?.osVersion, 40), queueSize: q, lastEmployeeName: str(body?.employeeName, 60) };
    if (body?.lat !== undefined || body?.lng !== undefined) { set.geoLat = coarse(body.lat); set.geoLng = coarse(body.lng); }
    const before: any = await this.r.posDeviceModel.findOneAndUpdate({ _id: d.deviceId, storeId: d.storeId, status: 'active' }, { $set: set }, { new: false }).select('forceLogoutAt').lean();
    const force = !!before?.forceLogoutAt;
    if (force) await this.r.posDeviceModel.updateOne({ _id: d.deviceId }, { $set: { forceLogoutAt: null } });
    return { success: true, data: { forceLogout: force, serverTime: new Date().toISOString() } };
  }

  private async owned(sellerId: string, storeId: string) {
    if (!(await this.r.storeModel.findOne({ _id: storeId, sellerId, isDelete: false }).select('_id').lean())) throw new ForbiddenException('Store not found or unauthorized');
  }

  async fleet(sellerId: string, storeId: string) {
    await this.owned(sellerId, storeId);
    const rows: any[] = await this.r.posDeviceModel.find({ storeId }).sort({ status: 1, lastSeenAt: -1 }).lean();
    const versions = rows.filter((x) => x.status === 'active' && x.appVersion).map((x) => x.appVersion as string);
    const newest = versions.sort(compareVersions).pop() ?? null;
    const now = Date.now();
    const devices = rows.map((x) => ({
      id: String(x._id), name: x.name, registerId: x.registerId, platform: x.platform ?? null, status: x.status,
      appVersion: x.appVersion ?? null, appBuild: x.appBuild ?? null, osVersion: x.osVersion ?? null,
      lastSeenAt: x.lastSeenAt ?? null, online: x.status === 'active' && !!x.lastSeenAt && now - new Date(x.lastSeenAt).getTime() < ONLINE_MS,
      queueSize: x.queueSize ?? null, lastEmployeeName: x.lastEmployeeName ?? null,
      location: x.geoLat != null && x.geoLng != null ? { lat: x.geoLat, lng: x.geoLng } : null,
      outdated: !!newest && !!x.appVersion && compareVersions(x.appVersion, newest) < 0, logoutPending: !!x.forceLogoutAt,
    }));
    return { success: true, data: { newestVersion: newest, devices, summary: { total: devices.length, online: devices.filter((x) => x.online).length, outdated: devices.filter((x) => x.outdated).length, queued: devices.reduce((s, x) => s + (x.queueSize ?? 0), 0) } } };
  }

  async remoteLogout(sellerId: string, storeId: string, deviceId: string) {
    await this.owned(sellerId, storeId);
    const res = await this.r.posDeviceModel.updateOne({ _id: deviceId, storeId, status: 'active' }, { $set: { forceLogoutAt: new Date() } });
    if (!res.matchedCount) throw new NotFoundException('Active device not found');
    await this.r.posAuditLogModel.create({ storeId, employeeId: sellerId, action: 'device_remote_logout', targetId: deviceId, targetType: 'device' }).catch(() => {});
    return { success: true, message: 'The till will sign out on its next check-in' };
  }

  // ── What's new ────────────────────────────────────────────────────────────────────────────────────────────
  /** Active notes newer than `since` (all when absent), newest first. */
  async whatsNew(since?: string) {
    const rows: any[] = await this.notes.find({ active: true }).sort({ publishedAt: -1 }).limit(50).lean();
    const items = rows.filter((n) => !since || compareVersions(n.version, since) > 0).slice(0, 20).map((n) => ({ id: String(n._id), version: n.version, title: n.title, items: n.items, publishedAt: n.publishedAt }));
    return { success: true, data: { items } };
  }

  private clean(body: any) {
    const version = str(body?.version, 20), title = str(body?.title, 80);
    if (!version || !/^\d+(\.\d+){1,3}$/.test(version)) throw new BadRequestException('version must look like 1.0.5');
    if (!title) throw new BadRequestException('title is required');
    const items = (Array.isArray(body?.items) ? body.items : []).map((x: any) => str(x, 200)).filter(Boolean).slice(0, 12);
    return { version, title, items, active: body?.active !== false };
  }
  async adminList() { return { success: true, data: await this.notes.find().sort({ publishedAt: -1 }).limit(200).lean() }; }
  async adminCreate(body: any) { return { success: true, data: await this.notes.create({ ...this.clean(body), publishedAt: new Date() }) }; }
  async adminUpdate(id: string, body: any) {
    const n = await this.notes.findByIdAndUpdate(id, { $set: this.clean(body) }, { new: true }).lean();
    if (!n) throw new NotFoundException('Release note not found');
    return { success: true, data: n };
  }
  async adminDelete(id: string) { await this.notes.deleteOne({ _id: id }); return { success: true }; }
}
