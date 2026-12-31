/* eslint-disable prettier/prettier */
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import {
  DecryptedWhatsAppConfig,
  WhatsAppConnectionResult,
  WhatsAppIncomingEvent,
  WhatsAppProvider,
  WhatsAppSendResult,
  WhatsAppTemplateInfo,
  WhatsAppTemplateMessage,
  WhatsAppTokenValidity,
} from '../interfaces/whatsapp-provider.interface';

const GRAPH_API_VERSION = 'v21.0';
const GRAPH_API_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;

/**
 * Meta WhatsApp Cloud API — the only WhatsApp provider, per Phase 2
 * sign-off (official Business API only, no third-party/unofficial clients).
 *
 * Endpoint shapes, the token-exchange call, and the webhook signature scheme
 * below are verified directly against developers.facebook.com (fetched
 * during Phase 5, not recalled from memory): the messages endpoint, the
 * `GET {base}/oauth/access_token` code exchange, `X-Hub-Signature-256`
 * (HMAC-SHA256 over the raw body, keyed by the platform App Secret — NOT a
 * per-store secret, see the webhook controller's class doc for why that
 * differs from the payment gateways), and the `debug_token` validity check.
 */
@Injectable()
export class WhatsAppCloudProvider implements WhatsAppProvider {
  private readonly logger = new Logger(WhatsAppCloudProvider.name);

  constructor(private readonly configService: ConfigService) {}

  private get appId(): string | undefined {
    return this.configService.get<string>('META_APP_ID');
  }

  private get appSecret(): string | undefined {
    return this.configService.get<string>('META_APP_SECRET');
  }

  async exchangeAuthCode(code: string): Promise<WhatsAppConnectionResult> {
    if (!this.appId || !this.appSecret) {
      throw new Error('META_APP_ID / META_APP_SECRET are not configured on this platform.');
    }
    const url = new URL(`${GRAPH_API_BASE}/oauth/access_token`);
    url.searchParams.set('client_id', this.appId);
    url.searchParams.set('client_secret', this.appSecret);
    url.searchParams.set('code', code);

    const res = await fetch(url.toString());
    if (!res.ok) {
      throw new Error(`WhatsApp token exchange failed (${res.status}): ${await res.text()}`);
    }
    const data = await res.json();
    if (!data.access_token) {
      throw new Error('WhatsApp token exchange response did not include an access_token');
    }
    return {
      accessToken: data.access_token,
      expiresAt: typeof data.expires_in === 'number' ? new Date(Date.now() + data.expires_in * 1000) : null,
    };
  }

  /**
   * `debug_token` is the source of truth for whether a stored token still
   * works — used both right after connecting (to confirm) and by the
   * scheduled refresh check (to catch a token the seller revoked in Meta
   * Business Manager rather than through us).
   */
  async checkTokenValidity(accessToken: string): Promise<WhatsAppTokenValidity> {
    if (!this.appId || !this.appSecret) {
      throw new Error('META_APP_ID / META_APP_SECRET are not configured on this platform.');
    }
    const url = new URL(`${GRAPH_API_BASE}/debug_token`);
    url.searchParams.set('input_token', accessToken);
    url.searchParams.set('access_token', `${this.appId}|${this.appSecret}`);

    const res = await fetch(url.toString());
    if (!res.ok) {
      return { isValid: false, expiresAt: null };
    }
    const data = await res.json();
    const info = data?.data ?? {};
    return {
      isValid: !!info.is_valid,
      // Meta returns 0 for "never expires" (System User tokens from Embedded Signup).
      expiresAt: info.expires_at ? new Date(info.expires_at * 1000) : null,
    };
  }

  async sendTemplateMessage(config: DecryptedWhatsAppConfig, to: string, message: WhatsAppTemplateMessage): Promise<WhatsAppSendResult> {
    const res = await fetch(`${GRAPH_API_BASE}/${config.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: message.templateName,
          language: { code: message.languageCode },
          ...(message.bodyParams?.length
            ? { components: [{ type: 'body', parameters: message.bodyParams.map((text) => ({ type: 'text', text })) }] }
            : {}),
        },
      }),
    });
    if (!res.ok) {
      const error = await res.text();
      this.logger.warn(`WhatsApp send failed for ${config.phoneNumberId} -> ${to}: ${error}`);
      return { success: false, error };
    }
    const data = await res.json();
    return { success: true, messageId: data?.messages?.[0]?.id };
  }


  /** A free-form reply: Meta accepts it only within 24 hours of the customer's last message. */
  async sendTextMessage(config: DecryptedWhatsAppConfig, to: string, text: string): Promise<WhatsAppSendResult> {
    const res = await fetch(`${GRAPH_API_BASE}/${config.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } }),
    });
    if (!res.ok) return { success: false, error: await res.text() };
    const data = await res.json();
    return { success: true, messageId: data?.messages?.[0]?.id };
  }

  /** Message templates of this WhatsApp Business Account (Graph: GET /{waba-id}/message_templates). */
  async listTemplates(accessToken: string, wabaId: string): Promise<{ ok: boolean; templates: WhatsAppTemplateInfo[]; error?: string }> {
    const url = new URL(`${GRAPH_API_BASE}/${wabaId}/message_templates`);
    url.searchParams.set('fields', 'name,language,status,category,components,rejected_reason');
    url.searchParams.set('limit', '100');
    const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) return { ok: false, templates: [], error: (await res.text()).slice(0, 300) };
    const data = await res.json();
    return {
      ok: true,
      templates: (data?.data ?? []).map((t: any) => ({
        id: t.id, name: t.name, language: t.language, status: t.status, category: t.category,
        rejectedReason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null,
        bodyText: (t.components ?? []).find((c: any) => c.type === 'BODY')?.text ?? '',
      })),
    };
  }

  /** Submits a template for Meta review (Graph: POST /{waba-id}/message_templates). It is unusable until Meta approves it. */
  async createTemplate(
    accessToken: string,
    wabaId: string,
    t: { name: string; language: string; category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION'; bodyText: string; examples: string[] },
  ): Promise<{ ok: boolean; id?: string; status?: string; error?: string }> {
    const res = await fetch(`${GRAPH_API_BASE}/${wabaId}/message_templates`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: t.name,
        language: t.language,
        category: t.category,
        components: [{ type: 'BODY', text: t.bodyText, ...(t.examples.length ? { example: { body_text: [t.examples] } } : {}) }],
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: data?.error?.error_user_msg ?? data?.error?.message ?? `HTTP ${res.status}` };
    return { ok: true, id: data?.id, status: data?.status };
  }

  /** Deletes every language variant of a template by name (Graph: DELETE /{waba-id}/message_templates?name=). */
  async deleteTemplate(accessToken: string, wabaId: string, name: string): Promise<{ ok: boolean; error?: string }> {
    const url = new URL(`${GRAPH_API_BASE}/${wabaId}/message_templates`);
    url.searchParams.set('name', name);
    const res = await fetch(url.toString(), { method: 'DELETE', headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return { ok: false, error: data?.error?.message ?? `HTTP ${res.status}` };
    }
    return { ok: true };
  }

  /** `X-Hub-Signature-256: sha256=<hex>`, HMAC-SHA256 over the raw body, keyed by the platform App Secret (shared across all stores — see class doc). */
  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
    if (!signatureHeader?.startsWith('sha256=')) return false;
    if (!this.appSecret) return false;
    const provided = signatureHeader.slice('sha256='.length);
    const expected = createHmac('sha256', this.appSecret).update(rawBody).digest('hex');
    const providedBuf = Buffer.from(provided, 'hex');
    const expectedBuf = Buffer.from(expected, 'hex');
    return providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf);
  }

  /**
   * Unlike the payment gateways, WhatsApp Cloud API has no per-store
   * webhook URL — every store's events arrive at ONE app-level endpoint, so
   * attribution is payload-based: `entry[].changes[].value.metadata.phone_number_id`
   * identifies which store's `StoreIntegration` this event belongs to.
   */
  parseWebhookPayload(rawBody: Buffer): WhatsAppIncomingEvent {
    const payload = JSON.parse(rawBody.toString('utf8'));
    const value = payload?.entry?.[0]?.changes?.[0]?.value;
    // Defense-in-depth: the signature check above already restricts this
    // payload to something Meta actually signed, but never let an
    // attacker-shaped value (e.g. a NoSQL-operator object smuggled in place
    // of a string) reach the `config.phoneNumberId` lookup this feeds —
    // only a genuine string is ever treated as an id.
    const rawPhoneNumberId = value?.metadata?.phone_number_id;
    const phoneNumberId: string | null = typeof rawPhoneNumberId === 'string' ? rawPhoneNumberId : null;
    const type: WhatsAppIncomingEvent['type'] = value?.statuses ? 'message_status' : value?.messages ? 'inbound_message' : 'unknown';
    return { type, phoneNumberId, raw: payload };
  }

  /**
   * Proves this token can use this number: the number must be listed on the WhatsApp Business Account the signup popup
   * named, read with the seller's own token. Stops one store from claiming another's number (inbound webhooks are routed
   * by `phoneNumberId`).
   */
  async verifyPhoneNumberAccess(accessToken: string, wabaId: string, phoneNumberId: string): Promise<{ verified: boolean; displayPhone: string | null; verifiedName: string | null }> {
    const url = new URL(`${GRAPH_API_BASE}/${encodeURIComponent(wabaId)}/phone_numbers`);
    url.searchParams.set('fields', 'id,display_phone_number,verified_name');
    url.searchParams.set('limit', '100');
    const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) return { verified: false, displayPhone: null, verifiedName: null };
    const data = await res.json().catch(() => ({}));
    const phone = (data?.data ?? []).find((n: any) => String(n?.id) === String(phoneNumberId));
    return { verified: !!phone, displayPhone: phone?.display_phone_number ?? null, verifiedName: phone?.verified_name ?? null };
  }

  private async post(path: string, accessToken: string, body?: unknown): Promise<{ ok: boolean; error?: string }> {
    const res = await fetch(`${GRAPH_API_BASE}/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.ok) return { ok: true };
    const data = await res.json().catch(() => ({}));
    return { ok: false, error: data?.error?.error_user_msg ?? data?.error?.message ?? `HTTP ${res.status}` };
  }

  /** Without this Meta sends us no delivery reports or replies for the seller's account. */
  subscribeApp(accessToken: string, wabaId: string) {
    return this.post(`${encodeURIComponent(wabaId)}/subscribed_apps`, accessToken);
  }

  /** Makes a new number able to send through the Cloud API; `pin` becomes its two-step verification PIN. */
  registerPhoneNumber(accessToken: string, phoneNumberId: string, pin: string) {
    return this.post(`${encodeURIComponent(phoneNumberId)}/register`, accessToken, { messaging_product: 'whatsapp', pin });
  }
}
