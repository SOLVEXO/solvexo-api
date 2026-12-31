/* eslint-disable prettier/prettier */

/**
 * Order events a store can send to its customers over its own WhatsApp Business number, each with its own
 * on/off switch and its own (Meta-approved) template. Stored on `StoreIntegration.config.notifications`.
 */
export const WHATSAPP_EVENTS = ['order_confirmed', 'order_cancelled', 'order_refunded', 'order_shipped', 'order_delivered', 'cod_confirmation', 'booking_reminder', 'review_request'] as const;
export type WhatsAppEvent = (typeof WHATSAPP_EVENTS)[number];

/** Messages about an order: sent only when the buyer agreed at checkout. */
export const WHATSAPP_ORDER_EVENTS: readonly WhatsAppEvent[] = ['order_confirmed', 'order_cancelled', 'order_refunded', 'order_shipped', 'order_delivered'];

/** Values a template body variable ({{1}}, {{2}}...) can be mapped to. */
export const WHATSAPP_PARAM_TOKENS = [
  'order_id', 'order_number', 'customer_name', 'store_name', 'total', 'currency', 'carrier', 'tracking_number', 'refund_amount', 'confirm_url',
  'service_name', 'appointment_date', 'appointment_time', 'review_url',
] as const;
export type WhatsAppParamToken = (typeof WHATSAPP_PARAM_TOKENS)[number];

export interface WhatsAppEventSettings {
  enabled: boolean;
  templateName: string;
  languageCode: string;
  /** Ordered: element 0 fills {{1}}, element 1 fills {{2}}... */
  params: WhatsAppParamToken[];
}

export type WhatsAppEventVars = Partial<Record<WhatsAppParamToken, string | number | null | undefined>>;

// Shipped/delivered were always sent (when WhatsApp is connected) with exactly these templates — keep that
// behaviour as the default; the three new events are OFF until the seller turns them on.
export const DEFAULT_WHATSAPP_EVENT_SETTINGS: Record<WhatsAppEvent, WhatsAppEventSettings> = {
  order_confirmed: { enabled: false, templateName: 'order_confirmation', languageCode: 'en_US', params: ['order_number', 'store_name', 'total'] },
  order_cancelled: { enabled: false, templateName: 'order_cancelled', languageCode: 'en_US', params: ['order_number'] },
  order_refunded: { enabled: false, templateName: 'order_refunded', languageCode: 'en_US', params: ['order_number', 'refund_amount'] },
  order_shipped: { enabled: true, templateName: 'order_shipped', languageCode: 'en_US', params: ['order_id', 'carrier'] },
  order_delivered: { enabled: true, templateName: 'order_delivered', languageCode: 'en_US', params: ['order_id'] },
  // Asks a cash-on-delivery customer to confirm the order (COD protection); off until the store has an approved template.
  cod_confirmation: { enabled: false, templateName: 'cod_order_confirmation', languageCode: 'en_US', params: ['customer_name', 'order_number', 'total', 'confirm_url'] },
  // Appointment reminder; off until the store has an approved template.
  booking_reminder: { enabled: false, templateName: 'appointment_reminder', languageCode: 'en_US', params: ['customer_name', 'service_name', 'appointment_date', 'appointment_time'] },
  // "How did we do?" with the review link; off until the store has an approved template.
  review_request: { enabled: false, templateName: 'review_request', languageCode: 'en_US', params: ['customer_name', 'store_name', 'review_url'] },
};

export function isWhatsAppEvent(v: unknown): v is WhatsAppEvent {
  return typeof v === 'string' && (WHATSAPP_EVENTS as readonly string[]).includes(v);
}

/** Stored overrides merged over the defaults; garbage in storage never breaks a send. */
export function resolveWhatsAppEventSettings(config: Record<string, any> | undefined, event: WhatsAppEvent): WhatsAppEventSettings {
  const base = DEFAULT_WHATSAPP_EVENT_SETTINGS[event];
  const stored = config?.notifications?.[event];
  if (!stored || typeof stored !== 'object') return { ...base, params: [...base.params] };
  const params = Array.isArray(stored.params)
    ? (stored.params.filter((p: unknown) => (WHATSAPP_PARAM_TOKENS as readonly string[]).includes(p as string)) as WhatsAppParamToken[])
    : base.params;
  return {
    enabled: typeof stored.enabled === 'boolean' ? stored.enabled : base.enabled,
    templateName: typeof stored.templateName === 'string' && stored.templateName ? stored.templateName : base.templateName,
    languageCode: typeof stored.languageCode === 'string' && stored.languageCode ? stored.languageCode : base.languageCode,
    params: [...params],
  };
}

/** Body parameters in template order; a value the caller did not supply becomes "-" (Meta rejects empty parameters). */
export function buildWhatsAppBodyParams(params: WhatsAppParamToken[], vars: WhatsAppEventVars): string[] {
  return params.map((token) => {
    const v = vars[token];
    return v === undefined || v === null || String(v).trim() === '' ? '-' : String(v);
  });
}

/** Digits only, as the Cloud API wants (country code included, no "+", spaces or dashes). */
export function normalizeWhatsAppRecipient(phone: string): string {
  return String(phone ?? '').replace(/\D/g, '');
}

/**
 * The templates Solvexo submits to Meta for a seller, one per event. The {{n}} order matches the event's default params.
 * Meta refuses a body that starts or ends with a variable.
 */
export const STANDARD_WHATSAPP_TEMPLATES: Record<WhatsAppEvent, { body: string; examples: string[] }> = {
  order_confirmed: { body: 'Thank you for your order. Order {{1}} at {{2}} is confirmed. Total: {{3}}. We will update you when it ships.', examples: ['1042', 'Amara', 'PKR 2,500'] },
  order_cancelled: { body: 'Your order {{1}} has been cancelled. Contact the store if you have any question.', examples: ['1042'] },
  order_refunded: { body: 'A refund for your order {{1}} has been issued. Amount: {{2}}. It can take a few days to show.', examples: ['1042', 'PKR 500'] },
  order_shipped: { body: 'Good news, your order {{1}} has been shipped with {{2}}. It is on its way to you.', examples: ['1042', 'TCS'] },
  order_delivered: { body: 'Your order {{1}} has been delivered. Thank you for shopping with us.', examples: ['1042'] },
  cod_confirmation: { body: 'Hello {{1}}, please confirm your cash on delivery order {{2}} of {{3}} here: {{4}} Thank you.', examples: ['Sara', '1042', 'PKR 2,500', 'https://example.com/confirm'] },
  booking_reminder: { body: 'Hello {{1}}, this is a reminder for your {{2}} appointment on {{3}} at {{4}}. See you then.', examples: ['Sara', 'Haircut', '2027-01-05', '14:00'] },
  review_request: { body: 'Hello {{1}}, thank you for choosing {{2}}. Please tell us how it went: {{3}} Your feedback helps us.', examples: ['Sara', 'Amara', 'https://example.com/review'] },
};
