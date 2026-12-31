/* eslint-disable prettier/prettier */
process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY = process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY || 'spec-key-spec-key-spec-key-spec-key';

import { encryptCredential } from '../common/credential-encryption.util';
import { FakeModel } from '../digital-access/testing/fake-db.kit-spec';
import { WhatsAppInboxService } from './whatsapp-inbox.service';
import { WhatsAppSenderService } from './whatsapp-sender.service';

const S = 'store1';
const ORDER = 'a'.repeat(24);

function setup() {
  const integrations: any = new FakeModel();
  integrations.rows.push({
    _id: 'i1', storeId: S, type: 'whatsapp', provider: 'whatsapp_cloud', status: 'connected',
    credentialsEncrypted: encryptCredential(JSON.stringify({ accessToken: 't' }), 'INTEGRATIONS'),
    config: { wabaId: '111111', phoneNumberId: '222222' },
  });
  const orders: any = new FakeModel();
  const stores: any = new FakeModel();
  stores.rows.push({ _id: S, sellerId: 'seller1' });
  const messages: any = new FakeModel({ readBySeller: false });
  messages.unique = ['storeId', 'providerMessageId'];
  const sent: any[] = [];
  const alerts: any[] = [];
  const provider: any = {
    sendTextMessage: async (_c: any, to: string, text: string) => { sent.push({ to, text }); return { success: true, messageId: `out${sent.length}` }; },
    sendTemplateMessage: async (_c: any, to: string) => { sent.push({ to }); return { success: true, messageId: 't1' }; },
  };
  const db: any = { repositories: { storeIntegrationModel: integrations, orderModel: orders, storeModel: stores } };
  const moduleRef: any = { get: () => ({ notify: async (n: any) => { alerts.push(n); }, markMessageNotificationsRead: async () => undefined }) };
  const inbox = new WhatsAppInboxService(db, provider, moduleRef, messages);
  const sender = new WhatsAppSenderService(db, provider);
  return { inbox, sender, orders, messages, sent, alerts };
}

const incoming = (id: string, text: string) => ({
  phoneNumberId: '222222',
  payload: { entry: [{ changes: [{ value: { metadata: { phone_number_id: '222222' }, contacts: [{ wa_id: '923001234567', profile: { name: 'Sara' } }], messages: [{ id, from: '923001234567', type: 'text', text: { body: text } }] } }] }] },
});

describe('order messages need the buyer to agree', () => {
  const vars = { order_id: ORDER, carrier: 'TCS' };

  it('sends nothing for an order without the tick, and sends once it is there', async () => {
    const f = setup();
    f.orders.rows.push({ _id: ORDER, sellerOrders: [{ storeId: S }], whatsappUpdates: false });
    await f.sender.sendOrderTemplate(S, '03001234567', '', 'en_US', undefined, 'order_shipped', vars);
    expect(f.sent.length).toBe(0);
    f.orders.rows[0].whatsappUpdates = true;
    const res = await f.sender.sendOrderTemplate(S, '03001234567', '', 'en_US', undefined, 'order_shipped', vars);
    expect(res.ok).toBe(true);
    expect(f.sent.length).toBe(1);
  });

  it('never sends on the strength of another store’s order', async () => {
    const f = setup();
    f.orders.rows.push({ _id: ORDER, sellerOrders: [{ storeId: 'other' }], whatsappUpdates: true });
    await f.sender.sendOrderTemplate(S, '03001234567', '', 'en_US', undefined, 'order_shipped', vars);
    expect(f.sent.length).toBe(0);
  });
});

describe('WhatsApp inbox', () => {
  it('stores a customer message once and alerts the seller once while it waits', async () => {
    const f = setup();
    await f.inbox.onWebhook(incoming('m1', 'Where is my order?'));
    await f.inbox.onWebhook(incoming('m1', 'Where is my order?'));
    await f.inbox.onWebhook(incoming('m2', 'Hello?'));
    expect(f.messages.rows.length).toBe(2);
    expect(f.messages.rows[0].contactName).toBe('Sara');
    expect(f.alerts.length).toBe(1);
    expect(f.alerts[0].recipientId).toBe('seller1');
  });

  it('replies inside 24 hours and refuses after', async () => {
    const f = setup();
    await f.inbox.onWebhook(incoming('m1', 'Hi'));
    await f.inbox.reply(S, '923001234567', '  On the way  ');
    expect(f.sent[0]).toEqual({ to: '923001234567', text: 'On the way' });
    expect(f.messages.rows[1].direction).toBe('out');
    f.messages.rows[0].sentAt = new Date(Date.now() - 25 * 3600 * 1000);
    let error = '';
    await f.inbox.reply(S, '923001234567', 'late').catch((e: any) => { error = e.message; });
    expect(error).toContain('24 hours');
    expect(f.sent.length).toBe(1);
  });

  it('marks the chat read when the seller opens it', async () => {
    const f = setup();
    await f.inbox.onWebhook(incoming('m1', 'Hi'));
    const thread = await f.inbox.thread(S, '923001234567', 'seller1');
    expect(thread.messages.length).toBe(1);
    expect(f.messages.rows[0].readBySeller).toBe(true);
  });
});
