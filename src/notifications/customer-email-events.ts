/* eslint-disable prettier/prettier */

/**
 * The customer-facing emails a STORE sends (Shopify: Settings → Notifications → Customer notifications).
 * Each event has a default subject/message, the merge tags a seller may use, and an on/off switch.
 * Everything a seller can edit is plain text + {{tags}} — never HTML — so a template can't break the layout
 * or inject markup (see customer-email-template.util.ts).
 */
export const CUSTOMER_EMAIL_EVENTS = [
  'order_confirmation',
  'order_shipped',
  'order_ready_for_pickup',
  'order_delivered',
  'order_cancelled',
  'order_refunded',
  'order_edited',
  'return_update',
  'review_request',
  'question_answered',
  'b2b_invoice_reminder',
  'b2b_application_approved',
  'subscription_renewal_placed',
  'subscription_payment_reminder',
  'subscription_paused',
  'b2b_application_rejected',
  'cod_confirmation',
  'draft_order_invoice',
  'draft_order_overdue',
  'gift_card',
  'gift_card_updated',
  'gift_card_sent',
  'digital_purchase_delivered',
  'license_key_issued',
  'digital_access_link',
  'ticket_issued',
  'digital_file_updated',
  'membership_welcome',
  'membership_renewal_reminder',
  'membership_payment_failed',
  'membership_grace_period',
  'membership_cancelled',
  'membership_expired',
  'membership_proof_rejected',
  'membership_renewal_approved',
  'booking_confirmed',
  'booking_reminder',
  'booking_waitlist_open',
  'booking_followup',
  'booking_quote_sent',
  'booking_cancelled',
  'booking_advance_requested',
  'booking_advance_rejected',
  'booking_advance_expired',
  'booking_balance_reminder',
  'booking_run_confirmed',
  'loyalty_points_earned',
  'loyalty_points_expiring',
  'loyalty_vip_level',
] as const;

export type CustomerEmailEvent = (typeof CUSTOMER_EMAIL_EVENTS)[number];

export type CustomerEmailGroup = 'orders' | 'returns' | 'invoices' | 'digital' | 'bookings' | 'loyalty';

export interface CustomerEmailEventDef {
  /** Where the email is listed on the seller's Customer emails page. */
  group: CustomerEmailGroup;
  label: string;
  description: string;
  defaultSubject: string;
  defaultBody: string;
  /** Merge tags this event can fill — a template using any other tag is rejected on save. */
  variables: string[];
  /** Events that can be resent from the order page. */
  resendable: boolean;
  /** false = always sent (the seller triggers it by hand, or it carries the only copy of something). Default true. */
  canDisable?: boolean;
  /** false = off until the seller switches it on (marketing-style emails). Default true. */
  defaultEnabled?: boolean;
}

const COMMON = ['storeName', 'customerName', 'orderNumber', 'orderUrl'];

export const CUSTOMER_EMAIL_CATALOG: Record<CustomerEmailEvent, CustomerEmailEventDef> = {
  loyalty_points_earned: {
    group: 'loyalty',
    label: 'Points earned',
    description: 'Sent each time a customer earns loyalty points. Off until you switch it on.',
    defaultSubject: 'You earned {{points}} points at {{storeName}}',
    defaultBody: 'Hi {{customerName}},\n\nYou just earned {{points}} points at {{storeName}}. Your balance is now {{pointsBalance}} points.\n\nSpend them here: {{rewardsUrl}}',
    variables: ['storeName', 'customerName', 'points', 'pointsBalance', 'rewardsUrl'],
    resendable: false,
    defaultEnabled: false,
  },
  loyalty_points_expiring: {
    group: 'loyalty',
    label: 'Points about to expire',
    description: 'Sent a month before a customer\'s points expire (only if your program has an expiry).',
    defaultSubject: 'Your {{storeName}} points expire soon',
    defaultBody: 'Hi {{customerName}},\n\nYou have {{pointsBalance}} points at {{storeName}} and they expire on {{expiryDate}}.\n\nUse them here: {{rewardsUrl}}',
    variables: ['storeName', 'customerName', 'pointsBalance', 'expiryDate', 'rewardsUrl'],
    resendable: false,
  },
  loyalty_vip_level: {
    group: 'loyalty',
    label: 'New VIP level',
    description: 'Sent when a customer reaches a new VIP level.',
    defaultSubject: 'You reached {{tierName}} at {{storeName}}',
    defaultBody: 'Hi {{customerName}},\n\nCongratulations! You are now a {{tierName}} member of {{storeName}}. Your balance is {{pointsBalance}} points.\n\nSee your level: {{rewardsUrl}}',
    variables: ['storeName', 'customerName', 'tierName', 'pointsBalance', 'rewardsUrl'],
    resendable: false,
  },
  order_confirmation: {
    group: 'orders',
    label: 'Order confirmation',
    description: 'Sent to the customer as soon as they place an order.',
    defaultSubject: 'Your order from {{storeName}} is confirmed',
    defaultBody:
      'Hi {{customerName}},\n\nThanks for your order! Order {{orderNumber}} from {{storeName}} is confirmed.\n\n{{itemList}}\n\nSubtotal: {{subtotal}}\nShipping: {{shipping}}\nTax: {{tax}}\nTotal: {{total}}\n\nQuestions about this order? Just reply to this email.',
    variables: [...COMMON, 'itemList', 'subtotal', 'shipping', 'tax', 'total'],
    resendable: true,
  },
  order_shipped: {
    group: 'orders',
    label: 'Shipping confirmation',
    description: 'Sent when you mark an order (or part of it) as shipped.',
    defaultSubject: 'Your order #{{orderNumber}} from {{storeName}} has shipped',
    defaultBody:
      'Hi {{customerName}},\n\nGood news! Order #{{orderNumber}} from {{storeName}} is on its way.\n\n{{itemList}}\n\nCarrier: {{carrier}}\nTracking number: {{trackingNumber}}',
    variables: [...COMMON, 'itemList', 'carrier', 'trackingNumber', 'trackingUrl'],
    resendable: true,
  },
  order_ready_for_pickup: {
    group: 'orders',
    label: 'Ready for pickup',
    description: 'Sent when a local-pickup order is ready to collect.',
    defaultSubject: 'Your order #{{orderNumber}} is ready for pickup — {{storeName}}',
    defaultBody:
      'Hi {{customerName}},\n\nYour order #{{orderNumber}} from {{storeName}} is ready to collect.\n\nPickup location: {{pickupLocation}}\nAddress: {{pickupAddress}}\nInstructions: {{pickupInstructions}}',
    variables: [...COMMON, 'pickupLocation', 'pickupAddress', 'pickupInstructions'],
    resendable: true,
  },
  order_delivered: {
    group: 'orders',
    label: 'Delivered',
    description: 'Sent when an order is marked delivered (or picked up).',
    defaultSubject: 'Your order #{{orderNumber}} has been {{deliveryStatus}} — {{storeName}}',
    defaultBody:
      'Hi {{customerName}},\n\nOrder #{{orderNumber}} from {{storeName}} has been {{deliveryStatus}}. Thank you for shopping with us.',
    variables: [...COMMON, 'deliveryStatus'],
    resendable: true,
  },
  question_answered: {
    group: 'orders',
    label: 'Product question answered',
    description: 'Sent when you answer a product question for the first time, if the shopper left an email address.',
    defaultSubject: '{{storeName}} answered your question about {{productName}}',
    defaultBody:
      'Hi {{customerName}},\n\nYou asked about {{productName}}:\n{{questionText}}\n\n{{storeName}} answered:\n{{answerText}}\n\n{{productUrl}}',
    variables: ['storeName', 'customerName', 'productName', 'questionText', 'answerText', 'productUrl'],
    resendable: false,
  },
  review_request: {
    group: 'orders',
    label: 'Review request',
    description: 'Sent a few days after an order is delivered, asking the customer to review what they bought. Off until you switch it on.',
    defaultSubject: 'How was your order from {{storeName}}?',
    defaultBody:
      'Hi {{customerName}},\n\nYour order #{{orderNumber}} from {{storeName}} arrived a few days ago. We would love to hear what you think.\n\n{{itemList}}\n\nA short review helps other shoppers and means a lot to us.',
    variables: [...COMMON, 'itemList', 'reviewUrl'],
    resendable: false,
    defaultEnabled: false,
  },
  b2b_invoice_reminder: {
    group: 'invoices',
    label: 'Wholesale invoice reminder',
    description: 'Sent to a wholesale company when an order on payment terms is about to fall due, and every week while it is overdue (up to 4 times).',
    defaultSubject: 'Payment reminder for order #{{orderNumber}} from {{storeName}}',
    defaultBody:
      'Hi {{customerName}},\n\n{{reminderNote}}\n\nOrder #{{orderNumber}} (PO {{poNumber}}) from {{storeName}}\nAmount due: {{amountDue}}\nDue date: {{dueDate}}\n\nIf you have already paid, please ignore this email.',
    variables: [...COMMON, 'poNumber', 'amountDue', 'dueDate', 'reminderNote'],
    resendable: false,
  },
  subscription_renewal_placed: {
    group: 'orders',
    label: 'Subscription order placed',
    description: 'Sent when a subscription places its next order. The customer pays it like any other order.',
    defaultSubject: 'Your {{planName}} order #{{orderNumber}} from {{storeName}}',
    defaultBody:
      'Hi {{customerName}},\n\nYour subscription "{{planName}}" has placed order #{{orderNumber}} ({{amountDue}}). Please pay it using the payment details of your order.\n\nNext delivery: {{nextDate}}',
    variables: [...COMMON, 'planName', 'nextDate', 'amountDue'],
    resendable: false,
  },
  subscription_payment_reminder: {
    group: 'orders',
    label: 'Subscription payment reminder',
    description: 'Sent 3 and 5 days after a subscription order if it is still unpaid.',
    defaultSubject: 'Reminder: subscription order #{{orderNumber}} from {{storeName}} is unpaid',
    defaultBody: 'Hi {{customerName}},\n\n{{reason}}\n\nOrder #{{orderNumber}} of your subscription "{{planName}}" is still unpaid.',
    variables: [...COMMON, 'planName', 'reason'],
    resendable: false,
  },
  subscription_paused: {
    group: 'orders',
    label: 'Subscription paused',
    description: 'Sent when a subscription is paused automatically (unpaid order or an order that could not be placed).',
    defaultSubject: 'Your {{planName}} subscription at {{storeName}} is paused',
    defaultBody: 'Hi {{customerName}},\n\n{{reason}}',
    variables: ['storeName', 'customerName', 'planName', 'reason'],
    resendable: false,
  },
  b2b_application_approved: {
    group: 'invoices',
    label: 'Wholesale application approved',
    description: 'Sent to a customer when you approve their wholesale application.',
    defaultSubject: 'Your wholesale account at {{storeName}} is approved',
    defaultBody:
      'Hi {{customerName}},\n\nGood news: your wholesale application for {{companyName}} was approved. Sign in to see your wholesale prices and start ordering.\n\n{{decisionNote}}',
    variables: [...COMMON.filter((v) => v !== 'orderNumber' && v !== 'orderUrl'), 'companyName', 'decisionNote'],
    resendable: false,
  },
  b2b_application_rejected: {
    group: 'invoices',
    label: 'Wholesale application declined',
    description: 'Sent to a customer when you decline their wholesale application.',
    defaultSubject: 'About your wholesale application at {{storeName}}',
    defaultBody:
      'Hi {{customerName}},\n\nThank you for applying for a wholesale account for {{companyName}}. We are not able to approve it right now.\n\n{{decisionNote}}',
    variables: [...COMMON.filter((v) => v !== 'orderNumber' && v !== 'orderUrl'), 'companyName', 'decisionNote'],
    resendable: false,
  },
  cod_confirmation: {
    group: 'orders',
    label: 'Cash on delivery confirmation',
    description: 'Sent when a cash-on-delivery order needs the customer to confirm it (COD protection). The order is cancelled automatically if they do not confirm in time.',
    defaultSubject: 'Please confirm your order #{{orderNumber}} from {{storeName}}',
    defaultBody:
      'Hi {{customerName}},\n\nThank you for your order #{{orderNumber}} from {{storeName}} (cash on delivery, {{total}}).\n\nPlease confirm that you want this order within {{confirmHours}} hours, otherwise it will be cancelled automatically. Use the button below to confirm it, or to cancel it.\n\nConfirm: {{confirmUrl}}',
    variables: [...COMMON, 'total', 'confirmUrl', 'confirmHours'],
    resendable: false,
    canDisable: false,
  },
  order_cancelled: {
    group: 'orders',
    label: 'Order canceled',
    description: 'Sent when you cancel an order (or items in it).',
    defaultSubject: 'Your order #{{orderNumber}} from {{storeName}} was canceled',
    defaultBody:
      'Hi {{customerName}},\n\nOrder #{{orderNumber}} from {{storeName}} has been canceled.\n\n{{itemList}}\n\nIf a refund is due you will receive a separate refund email. Questions? Just reply to this email.',
    variables: [...COMMON, 'itemList'],
    resendable: true,
  },
  order_refunded: {
    group: 'orders',
    label: 'Refund',
    description: 'Sent when you refund an order or a return.',
    defaultSubject: 'Refund for order #{{orderNumber}} from {{storeName}}',
    defaultBody:
      'Hi {{customerName}},\n\nWe have refunded {{refundAmount}} for order #{{orderNumber}} from {{storeName}}.\n\nRefund method: {{refundMethod}}\n\nQuestions? Just reply to this email.',
    variables: [...COMMON, 'refundAmount', 'refundMethod'],
    resendable: true,
  },
  order_edited: {
    group: 'orders',
    label: 'Order edited',
    description: 'Sent when you change an order after it was placed (items, quantities or price).',
    defaultSubject: 'Your order #{{orderNumber}} from {{storeName}} was updated',
    defaultBody:
      'Hi {{customerName}},\n\n{{storeName}} updated order #{{orderNumber}}.\n\nNew total: {{newTotal}}\n{{changeNote}}\n\nQuestions? Just reply to this email.',
    variables: [...COMMON, 'newTotal', 'changeNote'],
    resendable: false,
  },
  return_update: {
    group: 'returns',
    label: 'Return & exchange updates',
    description: 'Sent when a return is approved, declined, received or closed, and when an exchange is created.',
    defaultSubject: '{{updateTitle}} — order #{{orderNumber}} from {{storeName}}',
    defaultBody:
      'Hi {{customerName}},\n\n{{updateTitle}}\n{{updateMessage}}\n\nOrder #{{orderNumber}} from {{storeName}}.\nQuestions? Just reply to this email.',
    variables: [...COMMON, 'updateTitle', 'updateMessage'],
    resendable: false,
  },
  draft_order_invoice: {
    group: 'invoices',
    label: 'Draft order invoice',
    description: 'Sent when you email an invoice for a draft order with a link to pay it.',
    defaultSubject: 'Invoice from {{storeName}} — {{invoiceTotal}}',
    defaultBody:
      'Hi {{customerName}},\n\nYou have a new invoice from {{storeName}} for {{invoiceTotal}}.\n{{dueText}}\n\nUse the button below to pay it securely online.',
    variables: ['storeName', 'customerName', 'invoiceTotal', 'dueText', 'invoiceUrl'],
    resendable: false,
    canDisable: false,
  },
  draft_order_overdue: {
    group: 'invoices',
    label: 'Overdue invoice reminder',
    description: 'Sent automatically when a draft-order invoice is still unpaid after its due date.',
    defaultSubject: 'Overdue invoice from {{storeName}} — {{invoiceTotal}}',
    defaultBody:
      'Hi {{customerName}},\n\nYour invoice from {{storeName}} for {{invoiceTotal}} was due by {{dueDate}} and is still unpaid.\n\nUse the button below to pay it securely online.',
    variables: ['storeName', 'customerName', 'invoiceTotal', 'dueDate', 'invoiceUrl'],
    resendable: false,
  },
  gift_card: {
    group: 'invoices',
    label: 'Gift card',
    description: 'Sent to the person who receives a gift card from your store.',
    defaultSubject: "You've received a {{giftCardValue}} gift card from {{storeName}}",
    defaultBody:
      "Hi {{customerName}},\n\nYou've received a gift card for {{storeName}}.\n\n{{giftCardMessage}}\n\nYour code: {{giftCardCode}}\nValue: {{giftCardValue}}\n\nEnter this code at checkout on {{storeName}} to redeem it.",
    variables: ['storeName', 'customerName', 'giftCardValue', 'giftCardCode', 'giftCardMessage'],
    resendable: false,
    canDisable: false,
  },
  gift_card_updated: {
    group: 'invoices',
    label: 'Gift card updated',
    description: 'Sent when you change a gift card\'s balance or disable it and choose to let the recipient know.',
    defaultSubject: 'Your {{storeName}} gift card was updated',
    defaultBody:
      'Hi {{customerName}},\n\nYour gift card for {{storeName}} was updated.\n\n{{giftCardChange}}\n{{giftCardReason}}\n\nGift card code: {{giftCardCode}}\nBalance now: {{giftCardBalance}}',
    variables: ['storeName', 'customerName', 'giftCardCode', 'giftCardBalance', 'giftCardChange', 'giftCardReason'],
    resendable: false,
  },
  gift_card_sent: {
    group: 'invoices',
    label: 'Gift card sent (to the buyer)',
    description: 'Sent to the customer who bought a gift card for someone else, to confirm it was delivered. The code itself goes only to the recipient.',
    defaultSubject: 'Your gift card from {{storeName}} was sent',
    defaultBody:
      'Hi {{customerName}},\n\nThanks for your purchase! Your {{giftCardValue}} gift card from {{storeName}} {{giftCardDelivery}}.\n\nIf they cannot find it, ask them to check their spam folder or contact us and we will send it again.',
    variables: ['storeName', 'customerName', 'giftCardValue', 'giftCardDelivery'],
    resendable: false,
  },
  digital_purchase_delivered: {
    group: 'digital',
    label: "Digital purchase ready",
    description: "Sent when a digital purchase is paid and the downloads are ready in the customer's library.",
    defaultSubject: "Your downloads from {{storeName}} are ready",
    defaultBody:
      "Hi {{customerName}},\n\nThanks for your purchase! {{productName}} is ready to download from your library:\n{{libraryUrl}}\n\nIf you have trouble, just reply to this email.",
    variables: ["storeName","customerName","productName","libraryUrl"],
    resendable: false,
  },
  license_key_issued: {
    group: 'digital',
    label: 'License key',
    description: 'Sent when a customer pays for a product that comes with a license key. The key is in the email, and stays in their account under License keys.',
    defaultSubject: 'Your license key for {{productName}}',
    defaultBody:
      'Hi {{customerName}},\n\nThanks for your purchase! Here is your license key for {{productName}}:\n\n{{licenseKey}}\n\nThis key works on up to {{activationLimit}} device(s).\n\nKeep this email. You can also find the key any time in your account:\n{{licensesUrl}}',
    variables: ['storeName', 'customerName', 'productName', 'licenseKey', 'activationLimit', 'licensesUrl'],
    resendable: false,
  },
  ticket_issued: {
    group: 'digital',
    label: 'Event tickets',
    description: 'Sent when a customer pays for an event ticket. The tickets are attached as a PDF and also stay in their account under Tickets.',
    defaultSubject: 'Your tickets for {{productName}}',
    defaultBody:
      'Hi {{customerName}},\n\nThanks for your purchase! Your tickets for {{productName}} are attached as a PDF ({{ticketCount}}).\n{{eventDate}}\n{{venue}}\n\nShow the code or barcode at the door. You can also open your tickets any time in your account:\n{{ticketsUrl}}',
    variables: ['storeName', 'customerName', 'productName', 'ticketCount', 'eventDate', 'venue', 'ticketsUrl'],
    resendable: false,
  },
  digital_access_link: {
    group: 'digital',
    label: 'Find my downloads link',
    description: 'Sent when a customer asks to find their downloads with an order number and email. The link opens their library for 30 minutes.',
    defaultSubject: 'Your downloads from {{storeName}}',
    defaultBody:
      'Hi {{customerName}},\n\nUse this link to open your downloads. It works for 30 minutes:\n{{libraryUrl}}\n\nIf you did not ask for this, you can ignore this email.',
    variables: ['storeName', 'customerName', 'libraryUrl'],
    resendable: false,
    canDisable: false,
  },
  booking_confirmed: {
    group: 'bookings',
    label: 'Appointment confirmed',
    description: 'Sent when an appointment is booked, confirmed by the store or moved to a new time.',
    defaultSubject: 'Your appointment with {{storeName}} is confirmed',
    defaultBody:
      'Hi {{customerName}},\n\nYour appointment is confirmed:\n{{serviceName}}\n{{bookingDate}} at {{bookingTime}}\n{{bookingLocation}}\n\n{{bookingNote}}\nYou can see, change or cancel it here:\n{{bookingUrl}}',
    variables: ['storeName', 'customerName', 'serviceName', 'bookingDate', 'bookingTime', 'bookingLocation', 'bookingNote', 'bookingUrl'],
    resendable: false,
  },
  booking_reminder: {
    group: 'bookings',
    label: 'Appointment reminder',
    description: 'Sent before an appointment. How long before is set per service (Appointments > Services > Reminder).',
    defaultSubject: 'Reminder: {{serviceName}} on {{bookingDate}}',
    defaultBody:
      'Hi {{customerName}},\n\nA reminder of your appointment with {{storeName}}:\n{{serviceName}}\n{{bookingDate}} at {{bookingTime}}\n{{bookingLocation}}\n\n{{bookingNote}}\nNeed to change it?\n{{bookingUrl}}',
    variables: ['storeName', 'customerName', 'serviceName', 'bookingDate', 'bookingTime', 'bookingLocation', 'bookingNote', 'bookingUrl'],
    resendable: false,
  },
  booking_waitlist_open: {
    group: 'bookings',
    label: 'A time opened up (waiting list)',
    description: 'Sent once to a customer on the waiting list when a time becomes free on the day they wanted.',
    defaultSubject: 'A time opened up at {{storeName}}',
    defaultBody: 'Hi {{customerName}},\n\nA time just opened up for {{serviceName}} on {{bookingDate}}.\nTimes go fast: book it here before someone else does:\n{{bookingUrl}}',
    variables: ['storeName', 'customerName', 'serviceName', 'bookingDate', 'bookingUrl'],
    resendable: false,
  },
  booking_cancelled: {
    group: 'bookings',
    label: 'Appointment cancelled',
    description: 'Sent when an appointment is cancelled, by the customer or by the store, with a link to book another time.',
    defaultSubject: 'Your appointment with {{storeName}} was cancelled',
    defaultBody:
      'Hi {{customerName}},\n\nThis appointment was cancelled:\n{{serviceName}}\n{{bookingDate}} at {{bookingTime}}\n\n{{bookingNote}}\nYou can book another time here:\n{{bookingUrl}}',
    variables: ['storeName', 'customerName', 'serviceName', 'bookingDate', 'bookingTime', 'bookingNote', 'bookingUrl'],
    resendable: false,
  },
  booking_advance_requested: {
    group: 'bookings',
    label: 'Advance needed to hold the booking',
    description: 'Sent right after booking a service that asks for an advance. Tells the customer how much to send, where, and by when, and links to upload the receipt.',
    defaultSubject: 'Send {{paymentAmount}} to hold your {{serviceName}} booking',
    defaultBody:
      'Hi {{customerName}},\n\nYour time is held until {{paymentDeadline}}:\n{{serviceName}}\n{{bookingDate}} at {{bookingTime}}\n\nTo confirm it, send {{paymentAmount}} to {{storeName}}:\n{{paymentInstructions}}\n\nThen upload your receipt here:\n{{bookingUrl}}\n\nIf the advance does not arrive in time, the time is released for someone else.',
    variables: ['storeName', 'customerName', 'serviceName', 'bookingDate', 'bookingTime', 'paymentAmount', 'paymentDeadline', 'paymentInstructions', 'bookingUrl'],
    resendable: false,
  },
  booking_advance_rejected: {
    group: 'bookings',
    label: 'Receipt not accepted',
    description: 'Sent when the store could not match the receipt a customer sent. The customer can send another one.',
    defaultSubject: '{{storeName}} could not confirm your payment',
    defaultBody:
      'Hi {{customerName}},\n\nWe could not accept the receipt you sent for {{serviceName}} on {{bookingDate}} at {{bookingTime}}.\n\nReason: {{rejectionReason}}\n\nPlease send a correct receipt here:\n{{bookingUrl}}',
    variables: ['storeName', 'customerName', 'serviceName', 'bookingDate', 'bookingTime', 'rejectionReason', 'bookingUrl'],
    resendable: false,
  },
  booking_run_confirmed: {
    group: 'bookings',
    label: 'Trip confirmed',
    description: 'Sent to every traveller when a trip or class that needed a minimum number of people has enough bookings and will run.',
    defaultSubject: 'Good news: your {{serviceName}} on {{bookingDate}} will run',
    defaultBody:
      'Hi {{customerName}},\n\nEnough people have booked, so your {{serviceName}} on {{bookingDate}} at {{bookingTime}} is going ahead.\n\nYou can see or change your booking here:\n{{bookingUrl}}',
    variables: ['storeName', 'customerName', 'serviceName', 'bookingDate', 'bookingTime', 'bookingUrl'],
    resendable: false,
  },
  booking_advance_expired: {
    group: 'bookings',
    label: 'Held time released',
    description: 'Sent when a booking waiting for its advance runs out of time and the time is released.',
    defaultSubject: 'Your held time at {{storeName}} was released',
    defaultBody:
      'Hi {{customerName}},\n\nWe did not receive the advance for {{serviceName}} on {{bookingDate}} at {{bookingTime}}, so the time was released.\n\nYou can book again here:\n{{bookingUrl}}',
    variables: ['storeName', 'customerName', 'serviceName', 'bookingDate', 'bookingTime', 'bookingUrl'],
    resendable: false,
  },
  booking_balance_reminder: {
    group: 'bookings',
    label: 'Balance due',
    description: 'Sent a few days before the balance of a booking is due, and again on the due day.',
    defaultSubject: 'Balance of {{paymentAmount}} due for {{serviceName}}',
    defaultBody:
      'Hi {{customerName}},\n\nThe remaining {{paymentAmount}} for your {{serviceName}} booking on {{bookingDate}} at {{bookingTime}} is due by {{paymentDeadline}}.\n\nSend it to {{storeName}}:\n{{paymentInstructions}}\n\nThen upload your receipt here:\n{{bookingUrl}}',
    variables: ['storeName', 'customerName', 'serviceName', 'bookingDate', 'bookingTime', 'paymentAmount', 'paymentDeadline', 'paymentInstructions', 'bookingUrl'],
    resendable: false,
  },
  booking_quote_sent: {
    group: 'bookings',
    label: 'Price sent',
    description: 'Sent when you answer a price request. The customer opens a private page to accept or decline.',
    defaultSubject: 'Your price from {{storeName}}: {{quoteTotal}}',
    defaultBody: 'Hi {{customerName}},\n\nHere is our price for {{serviceName}}: {{quoteTotal}}. It is open until {{quoteValidUntil}}.\n\nSee the details and accept or decline here:\n{{quoteUrl}}',
    variables: ['storeName', 'customerName', 'serviceName', 'quoteTotal', 'quoteValidUntil', 'quoteUrl'],
    resendable: false,
  },
  booking_followup: {
    group: 'bookings',
    label: 'Thank you + book again',
    description: 'Sent a day or two after an appointment is completed: thanks the customer and links straight back to the same service. Off until you switch it on.',
    defaultSubject: 'Thank you for visiting {{storeName}}',
    defaultBody: 'Hi {{customerName}},\n\nThank you for your {{serviceName}} appointment on {{bookingDate}}. We hope everything went well.\n\nWhen you are ready for the next one, you can book it here:\n{{bookingUrl}}',
    variables: ['storeName', 'customerName', 'serviceName', 'bookingDate', 'bookingUrl'],
    resendable: false,
    defaultEnabled: false,
  },
  digital_file_updated: {
    group: 'digital',
    label: "Digital file updated",
    description: "Sent to buyers when a new version of a file they own is published.",
    defaultSubject: "{{productName}} was updated",
    defaultBody:
      "Hi {{customerName}},\n\nA new version ({{versionLabel}}) of {{fileName}} in {{productName}} is available.\n{{changelog}}\n\nDownload it from your library:\n{{libraryUrl}}",
    variables: ["storeName","customerName","productName","fileName","versionLabel","changelog","libraryUrl"],
    resendable: false,
    defaultEnabled: true,
  },
  membership_welcome: {
    group: 'digital',
    label: "Membership welcome",
    description: "Sent when a customer joins a membership plan.",
    defaultSubject: "Welcome to {{planName}}",
    defaultBody:
      "Hi {{customerName}},\n\nWelcome to {{planName}} at {{storeName}}! You can manage your membership here:\n{{membershipUrl}}",
    variables: ["storeName","customerName","planName","membershipUrl"],
    resendable: false,
  },
  membership_renewal_reminder: {
    group: 'digital',
    label: "Membership renewal reminder",
    description: "Sent about 7 days before a membership renews.",
    defaultSubject: "Your {{planName}} renews soon",
    defaultBody:
      "Hi {{customerName}},\n\nYour {{planName}} membership at {{storeName}} renews on {{renewalDate}}.\nManage it here:\n{{membershipUrl}}",
    variables: ["storeName","customerName","planName","renewalDate","membershipUrl"],
    resendable: false,
  },
  membership_payment_failed: {
    group: 'digital',
    label: "Membership payment due",
    description: "Sent when a membership payment has not been received.",
    defaultSubject: "Payment needed for {{planName}}",
    defaultBody:
      "Hi {{customerName}},\n\nWe have not received the payment for your {{planName}} membership at {{storeName}}. Please complete it to keep your access.\n{{membershipUrl}}",
    variables: ["storeName","customerName","planName","membershipUrl"],
    resendable: false,
  },
  membership_grace_period: {
    group: 'digital',
    label: "Membership grace period",
    description: "Sent while a past-due membership is still within its grace period.",
    defaultSubject: "Your {{planName}} access is about to end",
    defaultBody:
      "Hi {{customerName}},\n\nYour payment for {{planName}} at {{storeName}} is still outstanding. Your access continues for a short time. Please pay to avoid losing it.\n{{membershipUrl}}",
    variables: ["storeName","customerName","planName","membershipUrl"],
    resendable: false,
  },
  membership_cancelled: {
    group: 'digital',
    label: "Membership cancelled",
    description: "Sent when a membership ends because it was cancelled.",
    defaultSubject: "Your {{planName}} membership has ended",
    defaultBody:
      "Hi {{customerName}},\n\nYour {{planName}} membership at {{storeName}} has ended. You can rejoin any time:\n{{membershipUrl}}",
    variables: ["storeName","customerName","planName","membershipUrl"],
    resendable: false,
  },
  membership_expired: {
    group: 'digital',
    label: "Membership expired",
    description: "Sent when a membership expires (unpaid or fixed length reached).",
    defaultSubject: "Your {{planName}} membership expired",
    defaultBody:
      "Hi {{customerName}},\n\nYour {{planName}} membership at {{storeName}} has expired. To get your access back, renew here:\n{{membershipUrl}}",
    variables: ["storeName","customerName","planName","membershipUrl"],
    resendable: false,
  },
  membership_proof_rejected: {
    group: 'digital',
    label: "Membership payment proof rejected",
    description: "Sent when the store could not confirm the payment receipt a member uploaded.",
    defaultSubject: "We could not confirm your payment for {{planName}}",
    defaultBody:
      "Hi {{customerName}},\n\n{{storeName}} could not confirm the payment you sent for {{planName}}.\nReason: {{rejectionReason}}\n\nPlease check it and upload the receipt again:\n{{membershipUrl}}",
    variables: ["storeName","customerName","planName","rejectionReason","membershipUrl"],
    resendable: false,
  },
  membership_renewal_approved: {
    group: 'digital',
    label: "Membership payment confirmed",
    description: "Sent when the store confirms a membership payment and the period is extended.",
    defaultSubject: "Payment confirmed for {{planName}}",
    defaultBody:
      "Hi {{customerName}},\n\n{{storeName}} confirmed your payment for {{planName}}. Your access now runs until {{periodEnd}}.\n\nThank you!\n{{membershipUrl}}",
    variables: ["storeName","customerName","planName","periodEnd","membershipUrl"],
    resendable: false,
  },
};

export function isCustomerEmailEvent(value: unknown): value is CustomerEmailEvent {
  return typeof value === 'string' && (CUSTOMER_EMAIL_EVENTS as readonly string[]).includes(value);
}

/** Merge tags a piece of template text uses (`{{name}}`). */
export function templateTags(text: string): string[] {
  const out = new Set<string>();
  for (const m of String(text ?? '').matchAll(/\{\{\s*([a-zA-Z][a-zA-Z0-9]*)\s*\}\}/g)) out.add(m[1]);
  return [...out];
}

/** Sample values used by the Preview button. */
export const CUSTOMER_EMAIL_SAMPLE_VARS: Record<string, string> = {
  points: '120', pointsBalance: '540', expiryDate: '30 Jan 2027', tierName: 'Gold', rewardsUrl: 'https://your-store.example/loyalty',
  questionText: 'Does it shrink after washing?',
  answerText: 'No, the fabric is pre-washed.',
  productUrl: 'https://example.com/product/classic-t-shirt',
  customerName: 'Alex',
  orderNumber: '1001',
  orderUrl: 'https://example.com/order-status/sample',
  itemList: 'Classic T-shirt × 2\nCanvas tote × 1',
  subtotal: 'Rs 4,500.00',
  shipping: 'Rs 200.00',
  tax: 'Rs 0.00',
  total: 'Rs 4,700.00',
  carrier: 'TCS',
  trackingNumber: 'TRK123456789',
  trackingUrl: 'https://example.com/track/TRK123456789',
  pickupLocation: 'Main store',
  pickupAddress: '12 Market Road, Karachi',
  pickupInstructions: 'Bring your order number',
  deliveryStatus: 'delivered',
  reviewUrl: 'https://example.com/orders/sample',
  poNumber: 'PO-2041',
  confirmUrl: 'https://example.com/cod-confirm/sample',
  confirmHours: '24',
  amountDue: 'Rs 125,000.00',
  reminderNote: 'This invoice is due soon.',
  companyName: 'Khan Traders',
  nextDate: '2026-12-01',
  reason: 'Your last order was not paid.',
  decisionNote: 'Reason: please send your business registration number.',
  refundAmount: 'Rs 1,200.00',
  refundMethod: 'Original payment method',
  newTotal: 'Rs 4,200.00',
  changeNote: 'One item was removed.',
  updateTitle: 'Your return was approved',
  updateMessage: 'Please send the item back using the label we emailed you.',
  invoiceTotal: 'Rs 12,000.00',
  dueText: 'Payment is due by 30 Oct 2026.',
  dueDate: '30 Oct 2026',
  invoiceUrl: 'https://example.com/pay-invoice/sample',
  giftCardValue: 'PKR 5,000',
  giftCardCode: 'GCB35B-4C5736',
  giftCardMessage: 'Happy birthday!',
  giftCardDelivery: 'was emailed to friend@example.com',
  giftCardBalance: 'PKR 2,000',
  giftCardChange: 'The balance changed from PKR 5,000 to PKR 2,000.',
  giftCardReason: 'Note from the store: Correction.',
  productName: 'Brand Kit',
  libraryUrl: 'https://example.com/library',
  licenseKey: 'AB7K-3MXQ-9PTD-HV2N',
  activationLimit: '2',
  licensesUrl: 'https://example.com/licenses',
  ticketCount: '2 tickets',
  eventDate: 'Date: Sat, 20 Dec 2026, 18:00',
  venue: 'Venue: Main Hall, Karachi',
  ticketsUrl: 'https://example.com/tickets',
  fileName: 'brand-kit.zip',
  versionLabel: '2.0',
  changelog: 'What is new: fixed icons.',
  planName: 'Gold',
  membershipUrl: 'https://example.com/memberships',
  renewalDate: '30 Oct 2026',
  serviceName: 'Haircut',
  bookingDate: 'Thu, 10 Dec 2026',
  bookingTime: '14:30',
  bookingLocation: 'Main store, 12 Market Road, Karachi',
  bookingNote: 'Video link: https://meet.example.com/abc',
  bookingUrl: 'https://example.com/book',
  rejectionReason: 'The amount on the receipt does not match.',
  paymentAmount: 'PKR 2,000',
  paymentDeadline: 'Thu, 10 Dec 2026, 18:00',
  paymentInstructions: 'Bank: Meezan Bank\nAccount title: Main Store\nAccount no: 0123456789',
  periodEnd: '2026-12-01',
  quoteTotal: 'USD 450', quoteValidUntil: '30 Jan 2027', quoteUrl: 'https://your-store.example/book?manage=q_sample',
};
