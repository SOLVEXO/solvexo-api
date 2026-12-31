/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectModel } from '@nestjs/mongoose';
import { OnEvent } from '@nestjs/event-emitter';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { decryptCredential } from '../common/credential-encryption.util';
import { advanceStatus, contactKey } from '../messaging-channels/messaging-rules.util';
import { mapWhatsAppWebhook, MappedInbound } from '../messaging-channels/whatsapp-webhook.mapping';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { WhatsAppCloudProvider } from './providers/whatsapp-cloud.provider';
import { WhatsAppChatMessage, WhatsAppChatMessageDocument } from './schemas/whatsapp-chat-message.schema';
import { readableMetaError } from './whatsapp-sender.service';

/** Meta's customer service window: free-form replies are allowed for this long after the customer's last message. */
export const WHATSAPP_REPLY_WINDOW_MS = 24 * 3600 * 1000;
const MAX_TEXT = 4096;

@Injectable()
export class WhatsAppInboxService {
  private readonly logger = new Logger(WhatsAppInboxService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly provider: WhatsAppCloudProvider,
    private readonly moduleRef: ModuleRef,
    @InjectModel(WhatsAppChatMessage.name) private readonly messages: Model<WhatsAppChatMessageDocument>,
  ) {}

  private integrationBy(filter: Record<string, unknown>): Promise<any> {
    return this.db.repositories.storeIntegrationModel.findOne({ type: 'whatsapp', provider: 'whatsapp_cloud', ...filter }) as any;
  }

  /** The webhook controller has already checked Meta's signature. */
  @OnEvent('whatsapp.webhook')
  async onWebhook(evt: { phoneNumberId: string | null; payload: any }) {
    try {
      const mapped = mapWhatsAppWebhook(evt?.payload);
      const phoneNumberId = evt?.phoneNumberId ?? mapped.phoneNumberId;
      if (!phoneNumberId || (!mapped.inbound.length && !mapped.statuses.length)) return;
      const integration = await this.integrationBy({ 'config.phoneNumberId': phoneNumberId });
      if (!integration) return;
      const storeId = String(integration.storeId);
      for (const m of mapped.inbound) await this.receive(storeId, m);
      for (const s of mapped.statuses) {
        const row: any = await this.messages.findOne({ storeId, providerMessageId: s.id, direction: 'out' }).select('status').lean();
        if (!row) continue;
        const next = advanceStatus(row.status, s.status);
        if (next !== row.status) await this.messages.updateOne({ _id: row._id }, { $set: { status: next, ...(next === 'failed' ? { error: s.error ?? 'Delivery failed' } : {}) } });
      }
    } catch (err: any) {
      this.logger.warn(`WhatsApp inbox handling failed: ${err?.message}`);
    }
  }

  private async receive(storeId: string, m: MappedInbound) {
    const key = contactKey(m.from);
    if (!key) return;
    const alreadyUnread = await this.messages.exists({ storeId, contactKey: key, direction: 'in', readBySeller: false });
    try {
      await this.messages.create({
        storeId, contactKey: key, contactName: m.name?.slice(0, 120) ?? null, direction: 'in',
        text: m.text.slice(0, MAX_TEXT), type: m.type, providerMessageId: m.id, sentAt: new Date(),
      });
    } catch (err: any) {
      if (err?.code === 11000) return;
      throw err;
    }
    // One alert per waiting conversation, not one per line the customer types.
    if (!alreadyUnread) await this.alertSeller(storeId, key, m.name, m.text);
  }

  private async alertSeller(storeId: string, key: string, name: string | null, text: string) {
    try {
      const store: any = await this.db.repositories.storeModel.findById(storeId).select('sellerId').lean();
      if (!store) return;
      await this.moduleRef.get(NotificationsService, { strict: false }).notify({
        recipientId: String(store.sellerId),
        recipientRole: 'seller',
        storeId,
        type: NOTIFICATION_TYPES.NEW_MESSAGE,
        title: `WhatsApp message from ${name || `+${key}`}`,
        body: text ? text.slice(0, 120) : 'Sent an attachment',
        data: { channel: 'whatsapp', conversationId: `whatsapp:${storeId}:${key}` },
      });
    } catch (err: any) {
      this.logger.warn(`WhatsApp message alert failed: ${err?.message}`);
    }
  }

  async conversations(storeId: string) {
    const [rows, integration] = await Promise.all([
      this.messages.aggregate([
        { $match: { storeId } },
        { $sort: { sentAt: -1 } },
        {
          $group: {
            _id: '$contactKey',
            lastText: { $first: '$text' }, lastType: { $first: '$type' }, lastDirection: { $first: '$direction' }, lastAt: { $first: '$sentAt' },
            unread: { $sum: { $cond: [{ $and: [{ $eq: ['$direction', 'in'] }, { $eq: ['$readBySeller', false] }] }, 1, 0] } },
            name: { $max: '$contactName' },
          },
        },
        { $sort: { lastAt: -1 } },
        { $limit: 100 },
      ]),
      this.integrationBy({ storeId }),
    ]);
    return {
      connected: integration?.status === 'connected',
      conversations: rows.map((r: any) => ({
        phone: r._id, name: r.name ?? null, lastText: r.lastText, lastType: r.lastType,
        lastDirection: r.lastDirection, lastAt: r.lastAt, unread: r.unread,
      })),
    };
  }

  private async replyUntil(storeId: string, key: string): Promise<Date | null> {
    const last: any = await this.messages.findOne({ storeId, contactKey: key, direction: 'in' }).sort({ sentAt: -1 }).select('sentAt').lean();
    if (!last) return null;
    const until = new Date(new Date(last.sentAt).getTime() + WHATSAPP_REPLY_WINDOW_MS);
    return until.getTime() > Date.now() ? until : null;
  }

  /** The latest messages of one customer; opening the conversation marks it read. */
  async thread(storeId: string, phone: string, sellerId: string) {
    const key = contactKey(phone);
    if (!key) throw new BadRequestException('Unknown number');
    const rows: any[] = await this.messages.find({ storeId, contactKey: key }).sort({ sentAt: -1 }).limit(200).lean();
    await this.messages.updateMany({ storeId, contactKey: key, direction: 'in', readBySeller: false }, { $set: { readBySeller: true } });
    try {
      await this.moduleRef.get(NotificationsService, { strict: false }).markMessageNotificationsRead(sellerId, NOTIFICATION_TYPES.NEW_MESSAGE, `whatsapp:${storeId}:${key}`);
    } catch { /* the bell clears on its own later */ }
    return {
      phone: key,
      replyUntil: await this.replyUntil(storeId, key),
      messages: rows.reverse().map((m) => ({
        id: String(m._id), direction: m.direction, text: m.text, type: m.type, status: m.status, error: m.error, sentAt: m.sentAt,
      })),
    };
  }

  async reply(storeId: string, phone: string, rawText: unknown) {
    const key = contactKey(phone);
    const text = typeof rawText === 'string' ? rawText.trim() : '';
    if (!key) throw new BadRequestException('Unknown number');
    if (!text) throw new BadRequestException('Write a message');
    if (text.length > MAX_TEXT) throw new BadRequestException(`Messages can be up to ${MAX_TEXT} characters`);
    const integration = await this.integrationBy({ storeId, status: 'connected' });
    if (!integration?.credentialsEncrypted || !integration.config?.phoneNumberId) throw new BadRequestException('Connect WhatsApp first');
    if (!(await this.replyUntil(storeId, key))) {
      throw new BadRequestException('WhatsApp allows a reply only within 24 hours of the customer’s last message.');
    }
    const { accessToken } = JSON.parse(decryptCredential(integration.credentialsEncrypted, 'INTEGRATIONS'));
    const result = await this.provider.sendTextMessage(
      { accessToken, phoneNumberId: integration.config.phoneNumberId, wabaId: integration.config.wabaId }, key, text,
    );
    if (!result.success) throw new BadRequestException(readableMetaError(result.error));
    const saved: any = await this.messages.create({
      storeId, contactKey: key, direction: 'out', text, type: 'text', providerMessageId: result.messageId ?? null, status: 'sent', readBySeller: true, sentAt: new Date(),
    });
    return { id: String(saved._id), direction: 'out', text, type: 'text', status: 'sent', error: null, sentAt: saved.sentAt };
  }
}
