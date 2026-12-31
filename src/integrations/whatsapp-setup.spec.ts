/* eslint-disable prettier/prettier */
process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY = process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY || 'spec-key-spec-key-spec-key-spec-key';

import { encryptCredential } from '../common/credential-encryption.util';
import { FakeModel } from '../digital-access/testing/fake-db.kit-spec';
import { WhatsAppSetupService } from './whatsapp-setup.service';
import { readableMetaError, WhatsAppSenderService } from './whatsapp-sender.service';
import { STANDARD_WHATSAPP_TEMPLATES, WHATSAPP_EVENTS, resolveWhatsAppEventSettings } from './whatsapp-events';

const S = 'store1';

function setup(over: { config?: any; templateStatus?: string; registerError?: string; sendError?: string; optedOut?: boolean } = {}) {
  const integrations: any = new FakeModel();
  integrations.rows.push({
    _id: 'i1', storeId: S, type: 'whatsapp', provider: 'whatsapp_cloud', status: 'connected',
    credentialsEncrypted: encryptCredential(JSON.stringify({ accessToken: 't' }), 'INTEGRATIONS'),
    config: { wabaId: '111111', phoneNumberId: '222222', ...(over.config ?? {}) },
  });
  const created: any[] = [];
  const sent: any[] = [];
  const registered: string[] = [];
  const provider: any = {
    subscribeApp: async () => ({ ok: true }),
    registerPhoneNumber: async (_t: string, _p: string, pin: string) => { registered.push(pin); return over.registerError ? { ok: false, error: over.registerError } : { ok: true }; },
    listTemplates: async () => ({ ok: true, templates: created.map((t) => ({ name: t.name, language: t.language, status: over.templateStatus ?? 'APPROVED' })) }),
    createTemplate: async (_t: string, _w: string, t: any) => { created.push(t); return { ok: true }; },
    sendTemplateMessage: async (_c: any, to: string, m: any) => { sent.push({ to, m }); return over.sendError ? { success: false, error: over.sendError } : { success: true, messageId: 'wamid.1' }; },
  };
  const log: any = new FakeModel();
  const consent: any = { exists: async () => (over.optedOut ? { _id: 'c' } : null) };
  const db: any = { repositories: { storeIntegrationModel: integrations } };
  const svc = new WhatsAppSetupService(db, provider, {} as any, log);
  const sender = new WhatsAppSenderService(db, provider, log, consent);
  return { svc, sender, integrations, created, sent, registered, log, config: () => integrations.rows[0].config };
}

describe('WhatsApp setup', () => {
  it('registers, submits every standard template and switches approved messages on', async () => {
    const f = setup();
    await f.svc.setup(S);
    expect(f.created.length).toBe(WHATSAPP_EVENTS.length);
    expect(f.registered[0].length).toBe(6);
    expect(resolveWhatsAppEventSettings(f.config(), 'review_request').enabled).toBe(true);
    await f.svc.setup(S);
    expect(f.created.length).toBe(WHATSAPP_EVENTS.length);
    expect(f.registered.length).toBe(1);
  });

  it('keeps a switch the seller turned off, and waits for approval', async () => {
    const off = setup({ config: { notifications: { order_shipped: { enabled: false } } } });
    await off.svc.setup(S);
    expect(resolveWhatsAppEventSettings(off.config(), 'order_shipped').enabled).toBe(false);
    const waiting = setup({ templateStatus: 'PENDING' });
    await waiting.svc.setup(S);
    expect(resolveWhatsAppEventSettings(waiting.config(), 'review_request').enabled).toBe(false);
  });

  it('shows why the number could not be registered', async () => {
    const f = setup({ registerError: 'Wrong PIN' });
    await f.svc.setup(S);
    expect(f.config().setup.problems[0]).toContain('Wrong PIN');
  });

  it('every standard template fills all its variables and does not start or end with one', () => {
    for (const event of WHATSAPP_EVENTS) {
      const t = STANDARD_WHATSAPP_TEMPLATES[event];
      const vars = t.body.match(/\{\{\d+\}\}/g) ?? [];
      expect(vars.length).toBe(resolveWhatsAppEventSettings(undefined, event).params.length);
      expect(t.examples.length).toBe(vars.length);
      expect(t.body.startsWith('{{') || t.body.endsWith('}}')).toBe(false);
    }
  });
});

describe('WhatsApp sending', () => {
  const on = { notifications: { review_request: { enabled: true } } };
  const vars = { customer_name: 'Sara', store_name: 'Amara', review_url: 'https://x' };

  it('adds the country code, records the message and follows the delivery report', async () => {
    const f = setup({ config: on });
    const res = await f.sender.sendOrderTemplate(S, '03001234567', '', 'en_US', undefined, 'review_request', vars);
    expect(res.ok).toBe(true);
    expect(f.sent[0].to).toBe('923001234567');
    await f.sender.applyDeliveryReports({ payload: { entry: [{ changes: [{ value: { metadata: { phone_number_id: '222222' }, statuses: [{ id: 'wamid.1', status: 'delivered' }] } }] }] } });
    expect(f.log.rows[0].status).toBe('delivered');
  });

  it('reports a refusal from Meta instead of pretending it was sent', async () => {
    const f = setup({ config: on, sendError: '{"error":{"message":"Template name does not exist"}}' });
    const res = await f.sender.sendOrderTemplate(S, '03001234567', '', 'en_US', undefined, 'review_request', vars);
    expect(res.ok).toBe(false);
    expect(f.log.rows[0].status).toBe('failed');
    expect(f.log.rows[0].error).toBe('Template name does not exist');
  });

  it('sends nothing to someone who replied STOP', async () => {
    const f = setup({ config: on, optedOut: true });
    await f.sender.sendOrderTemplate(S, '03001234567', '', 'en_US', undefined, 'review_request', vars);
    expect(f.sent.length).toBe(0);
    expect(readableMetaError('plain text')).toBe('plain text');
  });
});
