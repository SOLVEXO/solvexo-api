/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { randomInt } from 'crypto';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { RedisService } from '../redis/redis.service';
import { decryptCredential, encryptCredential } from '../common/credential-encryption.util';
import { WhatsAppCloudProvider } from './providers/whatsapp-cloud.provider';
import { WhatsAppSendLog, WhatsAppSendLogDocument } from './schemas/whatsapp-send-log.schema';
import { STANDARD_WHATSAPP_TEMPLATES, WHATSAPP_EVENTS, resolveWhatsAppEventSettings } from './whatsapp-events';

const WAITING = ['PENDING', 'IN_APPEAL'];
const REFRESH_AFTER_MS = 2 * 60_000;

/**
 * Everything between "the seller pressed Connect" and "messages go out": register the number, subscribe to delivery
 * reports, submit the standard templates to Meta, follow their review and switch each message on once approved.
 * A choice the seller made on a switch is never overridden.
 */
@Injectable()
export class WhatsAppSetupService {
  private readonly logger = new Logger(WhatsAppSetupService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly provider: WhatsAppCloudProvider,
    private readonly redis: RedisService,
    @InjectModel(WhatsAppSendLog.name) private readonly log: Model<WhatsAppSendLogDocument>,
  ) {}

  private find(storeId: string): Promise<any> {
    return this.db.repositories.storeIntegrationModel.findOne({ storeId, type: 'whatsapp', provider: 'whatsapp_cloud' });
  }

  private async save(id: any, $set: Record<string, unknown>) {
    await this.db.repositories.storeIntegrationModel.updateOne({ _id: id }, { $set });
  }

  private secrets(integration: any): { accessToken: string; pin?: string } {
    return JSON.parse(decryptCredential(integration.credentialsEncrypted, 'INTEGRATIONS'));
  }

  async setup(storeId: string): Promise<void> {
    const integration = await this.find(storeId);
    if (!integration?.credentialsEncrypted || integration.status !== 'connected') throw new BadRequestException('Connect WhatsApp first');
    const { wabaId, phoneNumberId, setup = {} } = integration.config ?? {};
    if (!wabaId || !phoneNumberId) throw new BadRequestException('Reconnect WhatsApp: the business account is missing');
    const secrets = this.secrets(integration);
    const problems: string[] = [];

    let subscribed = setup.subscribed === true;
    if (!subscribed) {
      const res = await this.provider.subscribeApp(secrets.accessToken, wabaId);
      subscribed = res.ok;
      if (!res.ok) problems.push(`Delivery reports: ${res.error}`);
    }

    let registered = setup.registered === true;
    if (!registered) {
      const pin = secrets.pin ?? String(randomInt(100000, 1000000));
      // The PIN is kept (encrypted) before Meta is told: it is needed to register this number again.
      await this.save(integration._id, { credentialsEncrypted: encryptCredential(JSON.stringify({ ...secrets, pin }), 'INTEGRATIONS') });
      const res = await this.provider.registerPhoneNumber(secrets.accessToken, phoneNumberId, pin);
      registered = res.ok;
      if (!res.ok) problems.push(`Number registration: ${res.error}`);
    }

    const list = await this.provider.listTemplates(secrets.accessToken, wabaId);
    if (!list.ok) {
      problems.push(`Templates: ${list.error}`);
    } else {
      for (const event of WHATSAPP_EVENTS) {
        const { templateName, languageCode } = resolveWhatsAppEventSettings(integration.config, event);
        if (list.templates.some((t) => t.name === templateName && t.language === languageCode)) continue;
        // A name the seller chose themselves is theirs to create.
        if (templateName !== resolveWhatsAppEventSettings(undefined, event).templateName) continue;
        const standard = STANDARD_WHATSAPP_TEMPLATES[event];
        const res = await this.provider.createTemplate(secrets.accessToken, wabaId, { name: templateName, language: languageCode, category: 'UTILITY', bodyText: standard.body, examples: standard.examples });
        if (!res.ok) problems.push(`${templateName}: ${res.error}`);
      }
    }
    await this.save(integration._id, { 'config.setup': { subscribed, registered, problems: problems.slice(0, 10), at: new Date() } });
    await this.refresh(storeId);
  }

  /** Reads Meta's verdict on the templates and switches approved messages on (unless the seller already chose). */
  async refresh(storeId: string): Promise<void> {
    const integration = await this.find(storeId);
    const wabaId = integration?.config?.wabaId;
    if (!integration?.credentialsEncrypted || integration.status !== 'connected' || !wabaId) return;
    const list = await this.provider.listTemplates(this.secrets(integration).accessToken, wabaId);
    if (!list.ok) return;

    const templates: Record<string, { status: string; reason: string | null }> = {};
    const $set: Record<string, unknown> = {};
    for (const event of WHATSAPP_EVENTS) {
      const s = resolveWhatsAppEventSettings(integration.config, event);
      const t = list.templates.find((x) => x.name === s.templateName && x.language === s.languageCode);
      const status = t ? String(t.status ?? '').toUpperCase() : 'MISSING';
      templates[event] = { status, reason: t?.rejectedReason && t.rejectedReason !== 'NONE' ? t.rejectedReason : null };
      const chosen = typeof integration.config?.notifications?.[event]?.enabled === 'boolean';
      if (status === 'APPROVED' && !chosen) $set[`config.notifications.${event}.enabled`] = true;
    }
    await this.save(integration._id, { ...$set, 'config.templates': templates, 'config.templatesAt': new Date() });
  }

  async status(storeId: string) {
    let integration = await this.find(storeId);
    const stale = () => {
      const at = integration?.config?.templatesAt;
      return !at || Date.now() - new Date(at).getTime() > REFRESH_AFTER_MS;
    };
    const waiting = () => Object.values(integration?.config?.templates ?? {}).some((t: any) => WAITING.includes(t.status));
    if (integration?.status === 'connected' && stale() && (waiting() || !integration.config?.templates)) {
      await this.refresh(storeId).catch(() => undefined);
      integration = await this.find(storeId);
    }
    const config = integration?.config ?? {};
    const messages = await this.log.find({ storeId }).sort({ createdAt: -1 }).limit(20).select('event to status error createdAt').lean();
    return {
      success: true,
      data: {
        connected: integration?.status === 'connected',
        phone: config.displayPhone ?? null,
        setup: config.setup ? { subscribed: !!config.setup.subscribed, registered: !!config.setup.registered, problems: config.setup.problems ?? [] } : null,
        events: WHATSAPP_EVENTS.map((event) => {
          const s = resolveWhatsAppEventSettings(config, event);
          return { event, enabled: s.enabled, templateName: s.templateName, templateStatus: config.templates?.[event]?.status ?? 'MISSING', rejectedReason: config.templates?.[event]?.reason ?? null };
        }),
        messages,
      },
    };
  }

  /** Meta reviews templates on its own time: check the waiting ones hourly so messages switch on without the seller. */
  @Cron('40 * * * *')
  async followPendingTemplates() {
    await this.redis.withLock('cron-lock:whatsapp-templates', 20 * 60_000, async () => {
      const connected: any[] = await this.db.repositories.storeIntegrationModel.find({ type: 'whatsapp', status: 'connected' }).select('storeId config').lean();
      for (const c of connected) {
        if (!Object.values(c.config?.templates ?? {}).some((t: any) => WAITING.includes(t.status))) continue;
        await this.refresh(String(c.storeId)).catch((e: any) => this.logger.warn(`Template check for store ${c.storeId} failed: ${e?.message}`));
      }
    });
  }
}
