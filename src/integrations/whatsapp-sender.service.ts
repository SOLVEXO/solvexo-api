/* eslint-disable prettier/prettier */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { OnEvent } from '@nestjs/event-emitter';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { decryptCredential } from '../common/credential-encryption.util';
import { WhatsAppCloudProvider } from './providers/whatsapp-cloud.provider';
import { WhatsAppSendLog, WhatsAppSendLogDocument } from './schemas/whatsapp-send-log.schema';
import { MessagingConsent, MessagingConsentDocument } from '../messaging-channels/messaging.schema';
import { advanceStatus, contactKey } from '../messaging-channels/messaging-rules.util';
import { mapWhatsAppWebhook } from '../messaging-channels/whatsapp-webhook.mapping';
import {
  WHATSAPP_ORDER_EVENTS,
  WhatsAppEvent,
  WhatsAppEventVars,
  buildWhatsAppBodyParams,
  normalizeWhatsAppRecipient,
  resolveWhatsAppEventSettings,
} from './whatsapp-events';

export interface WhatsAppSendOutcome { ok: boolean; skipped?: boolean; error?: string }

const SKIPPED: WhatsAppSendOutcome = { ok: false, skipped: true };

/** Meta answers with a JSON error; the seller only needs its sentence. */
export function readableMetaError(raw: unknown): string {
  const text = String(raw ?? '').trim();
  try {
    const e = JSON.parse(text)?.error;
    return String(e?.error_data?.details ?? e?.error_user_msg ?? e?.message ?? text).slice(0, 300);
  } catch {
    return text.slice(0, 300) || 'WhatsApp did not accept the message';
  }
}

/**
 * The one place that turns "send this order message to this store's customer" into an actual WhatsApp Cloud API
 * call — resolves the store's `StoreIntegration`, decrypts its token, and no-ops (not an error) when the store
 * hasn't connected WhatsApp. When an `event` is given, the store's own per-event switch, template name, language and
 * variable mapping (`config.notifications`, see whatsapp-events.ts) decide what is sent — a switched-off event sends
 * nothing. Every attempt is written to the send log, which the seller sees on the WhatsApp card.
 */
@Injectable()
export class WhatsAppSenderService {
  private readonly logger = new Logger(WhatsAppSenderService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly provider: WhatsAppCloudProvider,
    @Optional() @InjectModel(WhatsAppSendLog.name) private readonly log?: Model<WhatsAppSendLogDocument>,
    @Optional() @InjectModel(MessagingConsent.name) private readonly consent?: Model<MessagingConsentDocument>,
  ) {}

  async sendOrderTemplate(
    storeId: string,
    to: string,
    templateName: string,
    languageCode: string,
    bodyParams?: string[],
    event?: WhatsAppEvent,
    vars?: WhatsAppEventVars,
  ): Promise<WhatsAppSendOutcome> {
    const integration = await this.databaseService.repositories.storeIntegrationModel.findOne({
      storeId,
      type: 'whatsapp',
      provider: 'whatsapp_cloud',
      status: 'connected',
    });
    if (!integration?.credentialsEncrypted) return SKIPPED;

    const phoneNumberId = integration.config?.phoneNumberId;
    const wabaId = integration.config?.wabaId;
    if (!phoneNumberId) return SKIPPED;

    if (event) {
      const settings = resolveWhatsAppEventSettings(integration.config, event);
      if (!settings.enabled) return SKIPPED;
      templateName = settings.templateName;
      languageCode = settings.languageCode;
      if (vars) bodyParams = buildWhatsAppBodyParams(settings.params, vars);
    }

    if (event && WHATSAPP_ORDER_EVENTS.includes(event) && !(await this.buyerAgreed(storeId, vars?.order_id))) return SKIPPED;

    // With the country code: a local 03xx number is rejected by WhatsApp as typed.
    const key = contactKey(to);
    const recipient = key ?? normalizeWhatsAppRecipient(to);
    if (!recipient) return SKIPPED;
    // Someone who replied STOP to this store gets nothing more.
    if (key && this.consent && (await this.consent.exists({ storeId, channel: 'whatsapp', contactKey: key, status: 'opted_out' }))) return SKIPPED;

    let accessToken: string;
    try {
      accessToken = JSON.parse(decryptCredential(integration.credentialsEncrypted, 'INTEGRATIONS')).accessToken;
    } catch (err: any) {
      this.logger.error(`Failed to decrypt WhatsApp credentials for store ${storeId}: ${err?.message}`);
      return { ok: false, error: 'Reconnect WhatsApp' };
    }

    let result: { success: boolean; messageId?: string; error?: string };
    try {
      result = await this.provider.sendTemplateMessage(
        { accessToken, phoneNumberId, wabaId },
        recipient,
        { templateName, languageCode, bodyParams },
      );
    } catch (err: any) {
      result = { success: false, error: err?.message };
    }
    const error = result.success ? null : readableMetaError(result.error);
    if (error) this.logger.warn(`WhatsApp send failed for store ${storeId} -> ${recipient} (template "${templateName}"): ${error}`);
    await this.log
      ?.create({ storeId, event: event ?? templateName, to: recipient, providerMessageId: result.messageId ?? null, status: result.success ? 'sent' : 'failed', error })
      .catch(() => undefined);
    return result.success ? { ok: true } : { ok: false, error: error! };
  }

  private async buyerAgreed(storeId: string, orderId: unknown): Promise<boolean> {
    const id = String(orderId ?? '');
    if (!/^[a-f0-9]{24}$/i.test(id)) return false;
    const order = await this.databaseService.repositories.orderModel.exists({ _id: id, 'sellerOrders.storeId': storeId, whatsappUpdates: true });
    return !!order;
  }

  /** Delivery reports from Meta (the webhook has already checked the signature). */
  @OnEvent('whatsapp.webhook')
  async applyDeliveryReports(evt: { payload: any }) {
    if (!this.log) return;
    try {
      for (const s of mapWhatsAppWebhook(evt?.payload).statuses) {
        const row: any = await this.log.findOne({ providerMessageId: s.id }).select('status').lean();
        if (!row) continue;
        const next = advanceStatus(row.status, s.status);
        if (next === row.status) continue;
        await this.log.updateOne({ _id: row._id, status: row.status }, { $set: { status: next, ...(next === 'failed' ? { error: s.error ?? 'Delivery failed' } : {}) } });
      }
    } catch (err: any) {
      this.logger.warn(`WhatsApp delivery report handling failed: ${err?.message}`);
    }
  }
}
