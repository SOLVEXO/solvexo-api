/* eslint-disable prettier/prettier */
import { Injectable, Logger } from '@nestjs/common';
import * as admin from 'firebase-admin';
import { DatabaseService } from '@/database/databaseservice';

/**
 * Wraps firebase-admin messaging for the device-token-registry push model
 * (see NotificationsService/DeviceToken schema). Initialized lazily from
 * FIREBASE_SERVICE_ACCOUNT (base64-encoded service account JSON) so pushing
 * degrades to a no-op — instead of crashing boot — when that env var isn't
 * configured yet (matches this repo's "never let notifications break the
 * flow that triggered them" convention).
 */
@Injectable()
export class FirebaseAdminService {
  private readonly logger = new Logger(FirebaseAdminService.name);
  private messaging: admin.messaging.Messaging | null = null;
  private projectId: string | null = null;
  private initError: string | null = null;
  /** The last 10 till pushes (no tokens, no customer data) — shown to owners in push/status and written to the log. */
  private readonly pushLog: Array<{ at: string; type: string; orderNumber: string | null; storeId: string; targeted: number; accepted: number; failed: number; errorCodes: string[] }> = [];

  constructor(private readonly databaseService: DatabaseService) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw) {
      this.logger.warn('FIREBASE_SERVICE_ACCOUNT not set — push notifications are disabled');
      this.initError = 'FIREBASE_SERVICE_ACCOUNT is not set';
      return;
    }
    try {
      const serviceAccount = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
      if (!admin.apps.length) {
        admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
      }
      this.messaging = admin.messaging();
      this.projectId = typeof serviceAccount?.project_id === 'string' ? serviceAccount.project_id : null;
      if (!this.projectId) this.initError = 'The service account has no project_id';
    } catch (err) {
      this.initError = 'The service account could not be read';
      this.logger.error(`Failed to initialize firebase-admin: ${err?.message}`);
    }
  }

  /**
   * "Push configured" for the owner's Settings → Notifications. Never returns key material: only whether the credentials parsed, whether
   * they name a project, and (public) project id.
   */
  status(): { configured: boolean; ready: boolean; projectId: string | null; problem: string | null } {
    const configured = !!process.env.FIREBASE_SERVICE_ACCOUNT;
    const ready = !!this.messaging && !!this.projectId;
    return { configured, ready, projectId: ready ? this.projectId : null, problem: ready ? null : this.initError ?? 'Push is not initialised' };
  }

  recentPushes() {
    return [...this.pushLog];
  }

  private record(storeId: string, data: Record<string, string> | undefined, targeted: number, accepted: number, errorCodes: string[]) {
    const e = { at: new Date().toISOString(), type: data?.type ?? 'unknown', orderNumber: data?.orderNumber ?? null, storeId, targeted, accepted, failed: Math.max(0, targeted - accepted), errorCodes };
    this.pushLog.unshift(e);
    if (this.pushLog.length > 10) this.pushLog.length = 10;
    this.logger.log(`POS till push store=${storeId} type=${e.type} order=${e.orderNumber ?? '-'} targeted=${targeted} accepted=${accepted} errors=${errorCodes.join(',') || '-'}`);
  }

  /** A harmless test push to ONE till (no customer data). Returns what FCM said, without the token. */
  async sendTestToToken(token: string): Promise<{ sent: boolean; code?: string }> {
    if (!this.messaging) return { sent: false, code: 'not_configured' };
    try {
      await this.messaging.send({
        token,
        notification: { title: 'Test notification', body: 'Push works on this till.' },
        data: { type: 'pos_test' },
        android: { priority: 'high' },
        apns: { payload: { aps: { sound: 'default' } } },
      });
      return { sent: true };
    } catch (err: any) {
      this.logger.warn(`Test push failed: ${err?.code ?? err?.message}`);
      return { sent: false, code: String(err?.code ?? 'send_failed') };
    }
  }

  /**
   * L3.2 — pushes to every ACTIVE till of a store that registered a token (PosDevice.pushToken). Used for "New online order";
   * the payload must never carry customer data. Dead tokens are cleared from the till row.
   */
  async sendToPosTills(
    storeId: string,
    payload: { title: string; body: string; data?: Record<string, string> },
  ): Promise<number> {
    if (!this.messaging) {
      this.record(storeId, payload.data, 0, 0, ['not_configured']);
      return 0;
    }
    const model = this.databaseService.repositories.posDeviceModel;
    const rows: any[] = await model.find({ storeId, status: 'active', pushToken: { $ne: null } }).select('+pushToken').lean();
    const tokens = rows.map((r) => r.pushToken).filter(Boolean) as string[];
    if (!tokens.length) {
      this.record(storeId, payload.data, 0, 0, ['no_registered_tills']);
      return 0;
    }
    try {
      const result = await this.messaging.sendEachForMulticast({
        tokens,
        notification: { title: payload.title, body: payload.body },
        data: payload.data,
        android: { priority: 'high' },
        apns: { payload: { aps: { sound: 'default' } } },
      });
      const stale: string[] = [];
      const errorCodes: string[] = [];
      result.responses.forEach((res, i) => {
        const code = res.error?.code;
        if (!res.success && code) errorCodes.push(code);
        if (!res.success && (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token')) stale.push(tokens[i]);
      });
      if (stale.length) await model.updateMany({ pushToken: { $in: stale } }, { $set: { pushToken: null, pushTokenAt: null } });
      this.record(storeId, payload.data, tokens.length, result.successCount, [...new Set(errorCodes)]);
      return result.successCount;
    } catch (err) {
      this.record(storeId, payload.data, tokens.length, 0, [String(err?.code ?? 'send_failed')]);
      this.logger.error(`POS till push failed for store ${storeId}: ${err?.message}`);
      return 0;
    }
  }

  /** Pushes to every device registered for this user, pruning tokens FCM reports as dead. */
  async sendToUser(
    userId: string,
    payload: { title: string; body: string; data?: Record<string, string> },
  ): Promise<void> {
    if (!this.messaging) return;

    const tokens = await this.databaseService.repositories.deviceTokenModel
      .find({ userId })
      .lean();
    if (!tokens.length) return;

    const message: admin.messaging.MulticastMessage = {
      tokens: tokens.map((t) => t.fcmToken),
      notification: { title: payload.title, body: payload.body },
      data: payload.data,
      android: { priority: 'high' },
      apns: { payload: { aps: { sound: 'default' } } },
    };

    try {
      const result = await this.messaging.sendEachForMulticast(message);
      const stale: string[] = [];
      result.responses.forEach((res, i) => {
        if (!res.success && res.error?.code === 'messaging/registration-token-not-registered') {
          stale.push(tokens[i].fcmToken);
        }
      });
      if (stale.length) {
        await this.databaseService.repositories.deviceTokenModel.deleteMany({
          fcmToken: { $in: stale },
        });
      }
    } catch (err) {
      this.logger.error(`Push send failed for user ${userId}: ${err?.message}`);
    }
  }
}
