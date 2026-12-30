/* eslint-disable prettier/prettier */
import { formatStoreDate, resolveStoreTimeZone } from '../common/store-timezone.util';
import { moneyMark } from '../common/store-money.util';
import { searchStoreCustomers } from '../common/store-customer-search.util';
import { escapeEmailText, notificationEmailShell } from '../notifications/templates/notification-email.template';
import { emailUiStrings, isRtlLocale } from '../notifications/customer-email-locales';
import { resolveStoreAccent } from '../common/store-brand-accent.util';
import { buildInvoiceItemsHtml, buildInvoicePdf, fetchInvoiceLogo, invoiceNumber, type InvoiceStore } from './draft-order-invoice.util';
import { Injectable, BadRequestException, NotFoundException, Optional } from '@nestjs/common';
import { Types } from 'mongoose';
import { computeDraftTax } from './draft-tax.util';
import { B2BContextService, type BuyerContext } from '../b2b/b2b-context.service';
import { buildOrderB2B } from '../b2b/b2b-order.util';
import { toStripeAmount } from '@/common/stripe-amount.util';
import { availableStock, AVAILABLE_STOCK_EXPR } from '@/common/stock-availability.util';
import { drainLocationStock, restoreLocationStock } from '@/common/location-stock.util';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import Stripe from 'stripe';
import { DatabaseService } from '../database/databaseservice';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';
import { EmailService } from '../otp/services/email.service';
import { StripeConnectService } from '../stripe-connect/stripe-connect.service';
import { CommissionRulesService } from '../commission-rules/commission-rules.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { verifyStoreOwnershipStrict } from '../common/store-ownership.util';
import { FinanceService } from '../finance/finance.service';
import { CreateDraftOrderDto } from './dto/create-draft-order.dto';
import { UpdateDraftOrderDto } from './dto/update-draft-order.dto';

const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function round(n: number) {
  return Math.round(n * 100) / 100;
}

const PAYMENT_TERMS_DAYS: Record<string, number> = {
  due_on_receipt: 0,
  net_15: 15,
  net_30: 30,
  net_60: 60,
};

/** Server-computed due date — never trusts a client-supplied date, matching
 *  every other derived-value convention in this app. */
function computeDueDate(paymentTerms: string | null | undefined, from: Date): Date | null {
  if (!paymentTerms || !(paymentTerms in PAYMENT_TERMS_DAYS)) return null;
  const due = new Date(from);
  due.setDate(due.getDate() + PAYMENT_TERMS_DAYS[paymentTerms]);
  return due;
}

@Injectable()
export class DraftOrdersService {
  private stripe: InstanceType<typeof Stripe> | undefined;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly activityLogService: ActivityLogService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly emailService: EmailService,
    private readonly configService: ConfigService,
    private readonly stripeConnectService: StripeConnectService,
    private readonly commissionRulesService: CommissionRulesService,
    private readonly notificationsService: NotificationsService,
    private readonly financeService: FinanceService,
    // Wholesale drafts (company prices, rules, terms); plain drafts never touch it.
    @Optional() private readonly b2bContext?: B2BContextService,
  ) {
    const secretKey = this.configService.get<string>('STRIPE_SECRET_KEY')?.trim();
    if (secretKey) {
      this.stripe = new Stripe(secretKey, { apiVersion: '2025-04-30.basil' as any });
    }
  }

  private get repos() {
    return this.databaseService.repositories;
  }

  private assertStripeConfigured(): InstanceType<typeof Stripe> {
    if (!this.stripe) {
      throw new BadRequestException('Online invoice payments are not configured yet.');
    }
    return this.stripe;
  }

  /** Resolves each line item against the real Product/Variant (name/sku/image/
   *  options/type snapshot + current price as the default), same "snapshot at
   *  the moment it's added" convention every other order-shaped document in
   *  this app already follows — never a live join read at display time. */
  private async resolveItems(storeId: string, items: { productId?: string; variantId?: string; quantity: number; unitPrice?: number; custom?: boolean; name?: string; taxable?: boolean; requiresShipping?: boolean; type?: string }[], b2bCtx?: BuyerContext | null) {
    const resolved: any[] = [];
    const entries = b2bCtx && this.b2bContext ? await this.b2bContext.loadEntries(b2bCtx, items.filter((i) => !i.custom).map((i) => String(i.variantId))) : null;
    for (const item of items) {
      if (item.custom) {
        if (!item.name?.trim()) throw new BadRequestException('A custom item needs a name.');
        if (item.unitPrice === undefined) throw new BadRequestException(`Add a price for "${item.name.trim()}".`);
        resolved.push({
          // Keeps its placeholder id across edits, so an unchanged line does not look changed.
          productId: /^[a-f\d]{24}$/i.test(item.productId ?? '') ? item.productId : new Types.ObjectId().toString(),
          variantId: null,
          custom: true,
          taxable: item.taxable !== false,
          type: item.requiresShipping === false ? 'digital' : 'physical',
          name: item.name.trim(),
          image: null,
          sku: null,
          options: [],
          quantity: item.quantity,
          unitPrice: item.unitPrice,
        });
        continue;
      }
      const [product, variant] = await Promise.all([
        this.repos.productModel.findOne({ _id: item.productId, storeId, isDelete: { $ne: true } }).lean(),
        this.repos.productVariantModel.findOne({ _id: item.variantId, productId: item.productId, isDelete: false }).lean(),
      ]);
      if (!product || !variant) throw new BadRequestException(`Product or variant not found: ${item.productId}`);
      resolved.push({
        productId: item.productId,
        variantId: item.variantId,
        type: (product as any).type,
        name: (product as any).name,
        image: (product as any).images?.[0] ?? null,
        sku: (variant as any).sku ?? null,
        options: (variant as any).options ?? [],
        quantity: item.quantity,
        // Wholesale draft: the company's catalog price and quantity/availability rules, unless the seller typed a price.
        unitPrice: item.unitPrice ?? (b2bCtx && this.b2bContext && entries
          ? this.b2bContext.resolveLine(b2bCtx, entries, { productName: (product as any).name, product, variantId: String(item.variantId), basePrice: (variant as any).price, quantity: item.quantity }).unitPrice
          : (variant as any).price),
      });
    }
    return resolved;
  }

  private recalculate(draft: { items: { unitPrice: number; quantity: number }[]; discountType: string | null; discountValue: number; shippingAmount: number; taxAmount: number }) {
    const subtotal = round(draft.items.reduce((s, i) => s + i.unitPrice * i.quantity, 0));
    const discountAmount = round(
      draft.discountType === 'percentage' ? subtotal * ((draft.discountValue ?? 0) / 100)
      : draft.discountType === 'fixed' ? Math.min(draft.discountValue ?? 0, subtotal)
      : 0,
    );
    const total = round(Math.max(0, subtotal - discountAmount + (draft.shippingAmount ?? 0) + (draft.taxAmount ?? 0)));
    return { subtotal, discountAmount, total };
  }

  async create(storeId: string, sellerId: string, dto: CreateDraftOrderDto) {
    const store = await verifyStoreOwnershipStrict(this.repos.storeModel, storeId, sellerId);
    // Wholesale draft: resolve the company (this store, approved) and the customer it is for.
    let company: { ctx: BuyerContext; buyerUserId: string; buyerEmail: string } | null = null;
    if (dto.companyId) {
      if (!this.b2bContext) throw new BadRequestException('Wholesale is not available.');
      company = await this.b2bContext.getCompanyContext(storeId, dto.companyId, dto.customerId ?? null);
      if (!company) throw new BadRequestException('Company not found, not approved, or the customer is not one of its buyers.');
    }
    const items = await this.resolveItems(storeId, dto.items, company?.ctx);
    const base: Record<string, any> = {
      discountType: dto.discountType ?? null,
      discountValue: dto.discountValue ?? 0,
      shippingAmount: dto.shippingAmount ?? 0,
      // A tax-exempt company is never charged tax.
      taxAmount: company?.ctx.taxExempt ? 0 : dto.taxAmount ?? 0,
      autoTax: dto.autoTax === true,
      includedTaxAmount: 0,
    };
    if (base.autoTax && !company?.ctx.taxExempt) {
      Object.assign(base, await computeDraftTax(this.repos, storeId, {
        items, discountAmount: this.recalculate({ items, ...(base as any) }).discountAmount, shippingAmount: base.shippingAmount,
        customerId: dto.customerId, shippingAddress: dto.shippingAddress,
      }));
    }
    const { subtotal, discountAmount, total } = this.recalculate({ items, ...(base as any) });

    const draft = await this.repos.draftOrderModel.create({
      storeId,
      sellerId,
      customerId: company ? company.buyerUserId : dto.customerId ?? null,
      customerName: dto.customerName,
      customerEmail: dto.customerEmail ?? (company ? company.buyerEmail : null),
      customerPhone: dto.customerPhone ?? null,
      items,
      ...base,
      notes: dto.notes ?? '',
      currency: store.baseCurrency ?? 'PKR',
      subtotal, discountAmount, total,
      status: 'open',
      shippingAddress: dto.shippingAddress ?? null,
      // A wholesale draft is placed on the COMPANY's terms (see b2b below), never on the draft invoice terms.
      paymentTerms: company ? null : dto.paymentTerms ?? null,
      dueDate: company ? null : computeDueDate(dto.paymentTerms, new Date()),
      b2b: company && this.b2bContext ? this.b2bContext.snapshot(company.ctx, dto.poNumber) : null,
    });

    await this.activityLogService.log({
      storeId, category: 'orders', action: 'draft_order_created',
      description: `Draft order created for ${dto.customerName}`,
      actorId: sellerId, actorRole: 'seller', targetId: draft._id.toString(), targetType: 'draft_order',
    });

    return draft.toObject();
  }

  async list(storeId: string, sellerId: string, query: { status?: string; page?: number; limit?: number }) {
    await verifyStoreOwnershipStrict(this.repos.storeModel, storeId, sellerId);
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const filter: Record<string, any> = { storeId, isDelete: false };
    if (query.status) filter.status = query.status;
    const [items, total] = await Promise.all([
      this.repos.draftOrderModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.repos.draftOrderModel.countDocuments(filter),
    ]);
    return { items, total, page, limit };
  }

  async previewTax(storeId: string, sellerId: string, dto: UpdateDraftOrderDto) {
    await verifyStoreOwnershipStrict(this.repos.storeModel, storeId, sellerId);
    const items = await this.resolveItems(storeId, dto.items ?? []);
    const priced = { items, discountType: dto.discountType ?? null, discountValue: dto.discountValue ?? 0, shippingAmount: dto.shippingAmount ?? 0, taxAmount: 0 };
    return computeDraftTax(this.repos, storeId, {
      items, discountAmount: this.recalculate(priced).discountAmount, shippingAmount: priced.shippingAmount,
      customerId: dto.customerId, shippingAddress: dto.shippingAddress,
    });
  }

  private async getOwned(storeId: string, sellerId: string, id: string) {
    await verifyStoreOwnershipStrict(this.repos.storeModel, storeId, sellerId);
    const draft = await this.repos.draftOrderModel.findOne({ _id: id, storeId, isDelete: false }).lean();
    if (!draft) throw new NotFoundException('Draft order not found');
    return draft;
  }

  async getById(storeId: string, sellerId: string, id: string) {
    return this.getOwned(storeId, sellerId, id);
  }

  async update(storeId: string, sellerId: string, id: string, dto: UpdateDraftOrderDto) {
    const draft = await this.getOwned(storeId, sellerId, id);
    if (draft.status !== 'open') throw new BadRequestException('Only an open draft order can be edited.');

    // A wholesale draft keeps pricing its new items from the company's catalog.
    const draftCompanyId = (draft as any).b2b?.companyId as string | undefined;
    const company = draftCompanyId && this.b2bContext ? await this.b2bContext.getCompanyContext(storeId, draftCompanyId, draft.customerId ?? null) : null;
    const items = dto.items ? await this.resolveItems(storeId, dto.items, company?.ctx) : draft.items;
    const merged = {
      discountType: dto.discountType !== undefined ? dto.discountType : draft.discountType,
      discountValue: dto.discountValue !== undefined ? dto.discountValue : draft.discountValue,
      shippingAmount: dto.shippingAmount !== undefined ? dto.shippingAmount : draft.shippingAmount,
      taxAmount: (draft as any).b2b?.taxExempt ? 0 : dto.taxAmount !== undefined ? dto.taxAmount : draft.taxAmount,
      autoTax: dto.autoTax ?? !!(draft as any).autoTax,
      includedTaxAmount: 0,
    };
    if (merged.autoTax && !(draft as any).b2b?.taxExempt) {
      Object.assign(merged, await computeDraftTax(this.repos, storeId, {
        items: items as any, discountAmount: this.recalculate({ items: items as any, ...(merged as any) }).discountAmount, shippingAmount: merged.shippingAmount,
        customerId: dto.customerId !== undefined ? dto.customerId : draft.customerId,
        shippingAddress: dto.shippingAddress !== undefined ? dto.shippingAddress : draft.shippingAddress,
      }));
    }
    const { subtotal, discountAmount, total } = this.recalculate({ items, ...merged });

    const update: Record<string, any> = {
      ...merged, items, subtotal, discountAmount, total,
    };
    if (dto.customerId !== undefined) update.customerId = dto.customerId;
    if (dto.customerName !== undefined) update.customerName = dto.customerName;
    if (dto.customerEmail !== undefined) update.customerEmail = dto.customerEmail;
    if (dto.customerPhone !== undefined) update.customerPhone = dto.customerPhone;
    if (dto.notes !== undefined) update.notes = dto.notes;
    if (dto.shippingAddress !== undefined) update.shippingAddress = dto.shippingAddress;
    if (dto.paymentTerms !== undefined) {
      update.paymentTerms = dto.paymentTerms;
      update.dueDate = computeDueDate(dto.paymentTerms, new Date());
      // Re-arm the overdue check against the new due date, same convention
      // PurchaseOrdersService uses when a PO's expectedAt is edited.
      update.overdueReminderSentAt = null;
    }

    // Any priced-content change invalidates a previously-sent invoice link —
    // a stale emailed link must never be payable against an outdated total.
    // Re-sending (DraftOrdersService.sendInvoice) generates a fresh token.
    const pricedContentChanged = total !== draft.total || JSON.stringify(items) !== JSON.stringify(draft.items);
    if (pricedContentChanged && draft.invoiceToken) {
      update.invoiceToken = null;
      update.invoiceSentAt = null;
    }

    return this.repos.draftOrderModel.findByIdAndUpdate(id, { $set: update }, { new: true }).lean();
  }

  async cancel(storeId: string, sellerId: string, id: string) {
    const draft = await this.getOwned(storeId, sellerId, id);
    if (draft.status !== 'open') throw new BadRequestException('Only an open draft order can be cancelled.');
    return this.repos.draftOrderModel.findByIdAndUpdate(id, { $set: { status: 'cancelled', cancelledAt: new Date() } }, { new: true }).lean();
  }

  /** Real "Duplicate" — clones the customer/items/discount/shipping/tax/
   *  notes/shipping-address/payment-terms of an existing draft into a brand
   *  new `open` one. Never copies status/payment/invoice/order-linkage
   *  state — a duplicate is a fresh starting point, not a snapshot of where
   *  the original ended up. */
  async duplicate(storeId: string, sellerId: string, id: string) {
    const source = await this.getOwned(storeId, sellerId, id);
    const draft = await this.repos.draftOrderModel.create({
      storeId,
      sellerId,
      customerId: source.customerId,
      customerName: source.customerName,
      customerEmail: source.customerEmail,
      customerPhone: source.customerPhone,
      items: source.items,
      discountType: source.discountType,
      discountValue: source.discountValue,
      shippingAmount: source.shippingAmount,
      taxAmount: source.taxAmount,
      autoTax: !!(source as any).autoTax,
      includedTaxAmount: (source as any).includedTaxAmount ?? 0,
      notes: source.notes,
      currency: source.currency,
      subtotal: source.subtotal,
      discountAmount: source.discountAmount,
      total: source.total,
      status: 'open',
      shippingAddress: source.shippingAddress ?? null,
      paymentTerms: source.paymentTerms ?? null,
      dueDate: computeDueDate(source.paymentTerms, new Date()),
    });

    await this.activityLogService.log({
      storeId, category: 'orders', action: 'draft_order_created',
      description: `Draft order duplicated from ${source.customerName}'s draft`,
      actorId: sellerId, actorRole: 'seller', targetId: draft._id.toString(), targetType: 'draft_order',
    });

    return draft.toObject();
  }

  /** Real hard-delete (via the app's standard `isDelete` soft-delete
   *  convention) — restricted to a draft that was never completed. A
   *  completed draft has a real linked `Order` and must stay discoverable
   *  in history forever, same as every other order-shaped document in this
   *  app; `cancel()` remains the correct action for an open draft the
   *  seller no longer wants to complete but wants to keep a record of. */
  async deleteDraft(storeId: string, sellerId: string, id: string) {
    const draft = await this.getOwned(storeId, sellerId, id);
    if (draft.status === 'completed') {
      throw new BadRequestException('A completed draft order is linked to a real order and cannot be deleted.');
    }
    await this.repos.draftOrderModel.updateOne({ _id: id }, { $set: { isDelete: true } });
    return { success: true, message: 'Draft order deleted' };
  }

  // ── Send Invoice / public payment link ───────────────────────────────────

  /** Real "Send invoice" — emails the customer a secure link to a public
   *  payment page where they can pay online with a real Stripe charge.
   *  Requires a registered customer account (same hard boundary `complete()`
   *  already enforces — see DraftOrder.customerId's doc comment) and a real
   *  email address, since there's nowhere to send an invoice otherwise. */
  async sendInvoice(storeId: string, sellerId: string, id: string) {
    const draft = await this.getOwned(storeId, sellerId, id);
    if (draft.status !== 'open') throw new BadRequestException('Only an open draft order can be invoiced.');
    // An invoice asks for payment. A draft already marked as paid has nothing to ask for: turn it into an order instead.
    if (draft.isPaid) throw new BadRequestException('This draft order is already marked as paid, so there is nothing to invoice. Use Complete Order to turn it into an order.');
    // Like Shopify: an invoice can go to a typed-in (guest) email too — the customer account is created
    // when they actually pay (see ensureCustomerForDraft), not before.
    if (!draft.customerEmail) throw new BadRequestException("Add the customer's email address to send the invoice to.");
    if (!draft.customerId && !EMAIL_RX.test(String(draft.customerEmail).trim())) throw new BadRequestException('Enter a valid email address to send the invoice to.');
    if (draft.items.length === 0) throw new BadRequestException('This draft order has no items.');

    const store = await this.repos.storeModel.findOne({ _id: storeId, isDelete: false }).lean();
    if (!store) throw new NotFoundException('Store not found');

    const token = randomBytes(24).toString('hex');
    await this.repos.draftOrderModel.updateOne(
      { _id: id },
      { $set: { invoiceToken: token, invoiceSentAt: new Date() } },
    );

    const frontendBase = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
    const invoiceUrl = `${frontendBase}/pay-invoice/${token}`;

    const symbol = moneyMark(draft.currency, (store as any)?.currencyDisplay);
    const totalText = symbol.replace('{n}', () => draft.total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    // e-mail tags go in raw: the notification engine writes them in the store's price format itself
    const rawTotal = `${draft.currency} ${draft.total.toFixed(2)}`;
    // Fallback mail (used only if the store's notification templates fail): still in the store's brand.
    const html = notificationEmailShell(
      `Invoice from ${escapeEmailText((store as any).name)}`,
      `<p>Hi ${escapeEmailText(draft.customerName)},</p>
        <p>You have a new invoice for <strong>${escapeEmailText(symbol)} ${draft.total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>${draft.paymentTerms === 'due_on_receipt' ? ' due on receipt' : draft.dueDate ? ` due by ${formatStoreDate(draft.dueDate, store as any)}` : ''}.</p>
        <p style="color:#888;font-size:12px;">If the button doesn't work, copy this link: ${invoiceUrl}</p>`,
      { label: 'Pay invoice', url: invoiceUrl },
      { name: String((store as any).name ?? 'Store') },
    );
    const dueText = draft.paymentTerms === 'due_on_receipt' ? 'Payment is due on receipt.' : draft.dueDate ? `Payment is due by ${formatStoreDate(draft.dueDate, store as any)}.` : '';
    const invoiceDraft = {
      id: String(draft._id), customerName: draft.customerName, customerEmail: draft.customerEmail, currency: draft.currency,
      items: draft.items.map((i: any) => ({ name: i.name, options: i.options ?? [], sku: i.sku ?? null, quantity: i.quantity, unitPrice: i.unitPrice })),
      subtotal: draft.subtotal, discountAmount: draft.discountAmount, shippingAmount: draft.shippingAmount, taxAmount: draft.taxAmount, total: draft.total,
      notes: draft.notes, dueText,
      paid: !!draft.isPaid, paidAt: (draft as any).paidAt ?? null, customerPhone: draft.customerPhone ?? null,
      address: ((a: any) => (a ? [a.recipientName, a.addressLine1, a.addressLine2, [a.city, a.state, a.zipCode].filter(Boolean).join(', '), a.phoneNumber] : []))((draft as any).shippingAddress),
    };
    let invoicePdf: Buffer | null = null;
    try { invoicePdf = await buildInvoicePdf(invoiceDraft, await this.invoiceBranding(storeId, store), symbol, invoiceUrl); } catch { /* the mail still goes out without the PDF */ }
    // The store's Customer-notification settings decide on/off, text, sender and reply-to (see NotificationsService).
    const sent = await this.notificationsService.sendCustomerEmail({
      to: draft.customerEmail, storeId, event: 'draft_order_invoice',
      vars: { customerName: draft.customerName, invoiceTotal: rawTotal, dueText, invoiceUrl },
      cta: { label: 'Pay invoice', url: invoiceUrl },
      // The items in the mail body and the same invoice as a PDF (a failed PDF never stops the mail).
      extraHtml: buildInvoiceItemsHtml(invoiceDraft, symbol, emailUiStrings((store as any).defaultLanguage), isRtlLocale((store as any).defaultLanguage)),
      attachments: invoicePdf ? [{ filename: `Invoice-${invoiceNumber(String(draft._id)).slice(1)}.pdf`, content: invoicePdf, contentType: 'application/pdf' }] : undefined,
      force: true,
    });
    if (sent === 'failed') {
      // Template engine unavailable — fall back to the built-in mail so the invoice still goes out.
      await this.emailService.sendMail(draft.customerEmail, `Invoice from ${(store as any).name} — ${totalText}`, html, (store as any).contactEmail ?? null, undefined, undefined, (store as any).name, storeId).catch(() => {});
    }

    await this.activityLogService.log({
      storeId, category: 'orders', action: 'draft_order_invoice_sent',
      description: `Invoice sent to ${draft.customerEmail} for draft order`,
      actorId: sellerId, actorRole: 'seller', targetId: id, targetType: 'draft_order',
    });

    return { success: true, message: 'Invoice sent', data: { invoiceUrl } };
  }

  /** The store's brand for the invoice PDF: the same logo / accent colour the seller set for their customer emails
   *  (Settings > Notifications), else the active theme's main colour. Anything that fails just leaves that part out. */
  private async invoiceBranding(storeId: string, store: any): Promise<InvoiceStore> {
    const out: InvoiceStore = { name: store.name, timeZone: resolveStoreTimeZone(store), contactEmail: store.contactEmail ?? null, contactPhone: store.contactPhone ?? null };
    try {
      const r: any = this.repos;
      const settings: any = await r.storeNotificationSettingsModel?.findOne({ storeId, isDelete: false }).select('showLogo accentColor').lean();
      out.accent = await resolveStoreAccent(r, storeId, settings?.accentColor);
      if (settings?.showLogo !== false) out.logo = await fetchInvoiceLogo(store.logo);
    } catch { /* the PDF is branded as far as it can be */ }
    return out;
  }

  /** Called once daily by SchedulerService (`runLocked`) — real automated
   *  dunning for an open, invoiced draft order whose `dueDate` has passed
   *  without payment. Re-emails the customer the exact same "Pay Invoice"
   *  link `sendInvoice()` already generates (still valid — only priced-
   *  content changes invalidate it, not the passage of time) framed as
   *  overdue, and separately notifies the seller so they know to follow up.
   *  One reminder per overdue invoice (not a repeating nag) — see
   *  `overdueReminderSentAt`'s doc comment for how it re-arms on a
   *  payment-terms edit. */
  async sendOverdueInvoiceReminders(): Promise<void> {
    const overdue = await this.repos.draftOrderModel
      .find({
        status: 'open',
        isPaid: false,
        invoiceToken: { $ne: null },
        dueDate: { $lt: new Date() },
        overdueReminderSentAt: null,
        isDelete: false,
      })
      .lean();

    for (const draft of overdue) {
      const store = await this.repos.storeModel.findOne({ _id: draft.storeId, isDelete: false }).select('name timezone country currencyDisplay').lean();
      const storeName = (store as any)?.name ?? 'the store';
      const symbol = moneyMark(draft.currency, (store as any)?.currencyDisplay);
      const totalText = symbol.replace('{n}', () => draft.total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
      // e-mail tags go in raw: the notification engine writes them in the store's price format itself
      const rawTotal = `${draft.currency} ${draft.total.toFixed(2)}`;
      const frontendBase = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
      const invoiceUrl = `${frontendBase}/pay-invoice/${draft.invoiceToken}`;

      if (draft.customerId && draft.customerEmail) {
        const html = `
          <div style="font-family:sans-serif;max-width:520px;margin:0 auto;">
            <h2>Overdue invoice from ${storeName}</h2>
            <p>Hi ${draft.customerName},</p>
            <p>Your invoice for <strong>${totalText}</strong> was due by ${formatStoreDate(draft.dueDate!, store as any)} and is still unpaid.</p>
            <p><a href="${invoiceUrl}" style="display:inline-block;background:#D97757;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;">Pay Invoice</a></p>
            <p style="color:#888;font-size:12px;">If the button doesn't work, copy this link: ${invoiceUrl}</p>
          </div>`;
        await this.notificationsService.notify({
          recipientId: draft.customerId, recipientRole: 'user', storeId: draft.storeId,
          type: NOTIFICATION_TYPES.DRAFT_ORDER_INVOICE_OVERDUE,
          title: 'Overdue invoice',
          body: `Your invoice from ${storeName} for ${totalText} is overdue.`,
          data: { draftOrderId: draft._id.toString() },
          email: {
            subject: `Overdue invoice from ${storeName} — ${totalText}`, html,
            event: 'draft_order_overdue',
            vars: { customerName: draft.customerName, invoiceTotal: rawTotal, dueDate: formatStoreDate(draft.dueDate!, store as any), invoiceUrl },
            cta: { label: 'Pay invoice', url: invoiceUrl },
          },
        });
      }

      if (!draft.customerId && draft.customerEmail) {
        // Guest invoice: no account to notify, so the customer gets the plain email.
        await this.notificationsService.sendCustomerEmail({
          to: draft.customerEmail, storeId: draft.storeId, event: 'draft_order_overdue',
          vars: { customerName: draft.customerName, invoiceTotal: rawTotal, dueDate: formatStoreDate(draft.dueDate!, store as any), invoiceUrl },
          cta: { label: 'Pay invoice', url: invoiceUrl },
          force: true,
        });
      }

      await this.notificationsService.notify({
        recipientId: draft.sellerId, recipientRole: 'seller', storeId: draft.storeId,
        type: NOTIFICATION_TYPES.DRAFT_ORDER_INVOICE_OVERDUE,
        title: 'Customer invoice overdue',
        body: `${draft.customerName}'s invoice for ${totalText} was due ${formatStoreDate(draft.dueDate!, store as any)} and is still unpaid.`,
        data: { draftOrderId: draft._id.toString(), link: `/store/${draft.storeId}/draft-orders/${draft._id.toString()}` },
      });

      await this.repos.draftOrderModel.updateOne({ _id: draft._id }, { $set: { overdueReminderSentAt: new Date() } });
    }
  }

  /** Public, unauthenticated — resolves an invoice token to a sanitized
   *  summary for the payment page. Never exposes internal ids beyond what
   *  the page itself needs. */
  async getPublicInvoice(token: string) {
    const draft = await this.repos.draftOrderModel.findOne({ invoiceToken: token, isDelete: false }).lean();
    if (!draft) throw new NotFoundException('Invoice not found or the link has expired');
    if (draft.status !== 'open') throw new BadRequestException('This invoice is no longer open for payment.');

    const store = await this.repos.storeModel.findOne({ _id: draft.storeId, isDelete: false }).select('name logo currencyDisplay timezone country').lean();
    // the store's brand colour for the pay page (same rule as its customer emails and the PDF)
    let accentColor: string | null = null;
    try {
      const s: any = await (this.repos as any).storeNotificationSettingsModel?.findOne({ storeId: draft.storeId, isDelete: false }).select('accentColor').lean();
      accentColor = await resolveStoreAccent(this.repos as any, draft.storeId, s?.accentColor);
    } catch { /* the page then uses the default colour */ }

    return {
      accentColor,
      customerName: draft.customerName,
      storeName: (store as any)?.name ?? 'Store',
      storeLogo: (store as any)?.logo ?? null,
      items: draft.items.map((i: any) => ({ name: i.name, image: i.image, quantity: i.quantity, unitPrice: i.unitPrice })),
      subtotal: draft.subtotal,
      discountAmount: draft.discountAmount,
      shippingAmount: draft.shippingAmount,
      taxAmount: draft.taxAmount,
      total: draft.total,
      currency: draft.currency,
      currencyDisplay: (store as any)?.currencyDisplay ?? 'symbol',
      isPaid: draft.isPaid,
      dueDate: draft.dueDate,
      timeZone: resolveStoreTimeZone(store as any),
    };
  }

  /** Public, unauthenticated — creates a real Stripe PaymentIntent for the
   *  invoiced amount. Routes directly to the seller's own connected Stripe
   *  account when eligible — same real single-source-of-truth eligibility
   *  check (`StripeConnectService.getEligibleConnectAccountForStore` +
   *  `CommissionRulesService.resolveRate`) `PaymentService.initiatePayment`
   *  already uses for normal checkout, so a Connect-routed seller pays the
   *  identical effective commission rate either way. A draft order is
   *  always single-store, so the "only if single-store" gate that function
   *  needs doesn't apply here — every invoice is eligible to route through
   *  Connect if the seller has one. Falls back to the platform's shared
   *  account when the seller has no active Connect account, unchanged. The
   *  routing decision is recorded on the PaymentIntent's own `metadata` (no
   *  new DraftOrder schema field needed) so `finalizeInvoicePayment` can
   *  read it straight back off the webhook payload and stamp the resulting
   *  `SellerOrder.settledViaConnect`/`stripeConnectedAccountId` correctly —
   *  the same fields `OrdersService.recordSale`'s ledger-double-credit gate
   *  already checks for every other order. */
  async createInvoicePaymentIntent(token: string) {
    const draft = await this.repos.draftOrderModel.findOne({ invoiceToken: token, isDelete: false });
    if (!draft) throw new NotFoundException('Invoice not found or the link has expired');
    if (draft.status !== 'open') throw new BadRequestException('This invoice is no longer open for payment.');
    if (draft.isPaid) throw new BadRequestException('This invoice has already been paid.');

    const stripe = this.assertStripeConfigured();
    const amountCents = toStripeAmount(draft.total, draft.currency);
    if (amountCents < 50) throw new BadRequestException('Amount is too small to process');

    // The buyer's money goes to the seller's own connected account — never to
    // the platform's shared account (a store with no card provider can't take
    // card payments; the seller can still mark the invoice paid manually).
    const connectAccountId = await this.stripeConnectService.getEligibleConnectAccountForStore(draft.storeId);
    if (!connectAccountId) {
      throw new BadRequestException("This store hasn't set up online card payments yet. Please contact the store to arrange payment.");
    }
    // Card-network cost passed through (+ a custom per-seller commission, if one was agreed) — no plan commission on this rail.
    const applicationFeeAmountCents = await this.commissionRulesService.cardApplicationFeeCents(draft.storeId, amountCents, draft.currency);

    const paymentIntent = await stripe.paymentIntents.create({
      amount: amountCents,
      currency: draft.currency.toLowerCase(),
      metadata: {
        purpose: 'draft_order_invoice',
        draftOrderId: draft._id.toString(),
        invoiceToken: token,
        settledViaConnect: 'true',
        connectedAccountId: connectAccountId,
      },
      automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
      transfer_data: { destination: connectAccountId },
      application_fee_amount: applicationFeeAmountCents,
    });

    return { clientSecret: paymentIntent.client_secret, amount: draft.total, currency: draft.currency };
  }

  /** A guest draft (name + email typed in, no account) needs a real customer before it can become an order.
   *  Same identity rules as StoreService.createStoreCustomer: reuse this store's account with that email,
   *  else create one scoped to this store (no password), and make sure the customer shows in the store's list. */
  async ensureCustomerForDraft(draft: any): Promise<string> {
    if (draft.customerId) return String(draft.customerId);
    const email = String(draft.customerEmail ?? '').trim().toLowerCase();
    if (!EMAIL_RX.test(email) || email.length > 254) throw new BadRequestException('This draft has no valid customer email.');
    const { userModel, storeCustomerMetaModel, draftOrderModel } = this.repos;
    let user: any = await userModel.findOne({ storeId: draft.storeId, email, isDelete: { $ne: true } });
    if (!user) {
      user = await userModel.create({
        name: String(draft.customerName ?? '').trim().slice(0, 200) || email, email,
        phone: String(draft.customerPhone ?? '').trim() || undefined,
        storeId: draft.storeId, role: 'user', isVerified: false, status: 'active',
      });
    }
    const userId = String(user._id);
    await storeCustomerMetaModel.updateOne(
      { storeId: draft.storeId, userId },
      { $setOnInsert: { storeId: draft.storeId, userId, tags: [], notes: '', isArchived: false, marketingOptIn: false } },
      { upsert: true },
    );
    await draftOrderModel.updateOne({ _id: draft._id }, { $set: { customerId: userId } });
    draft.customerId = userId;
    return userId;
  }

  /** Called from PaymentService.stripeWebhook's `payment_intent.succeeded`
   *  dispatch (metadata.purpose === 'draft_order_invoice') — marks the
   *  invoice paid and auto-completes the draft into a real Order (safe to
   *  do unconditionally here: a guest invoice gets its customer account created first). */
  async finalizeInvoicePayment(paymentIntent: { id: string; amount?: number; metadata: Record<string, string> }) {
    const draftOrderId = paymentIntent.metadata?.draftOrderId;
    if (!draftOrderId) return;

    const draft: any = await this.repos.draftOrderModel.findOne({ _id: draftOrderId, isDelete: false });
    if (!draft || draft.invoiceIntentId === paymentIntent.id) return; // unknown, or this payment already made the order
    // Completed by an online payment before the payment id was recorded: a late redelivery, not a second payment.
    if (draft.status === 'completed' && draft.invoicePaidAt && !draft.invoiceIntentId) return;

    const connectInfo = {
      settledViaConnect: paymentIntent.metadata?.settledViaConnect === 'true',
      connectedAccountId: paymentIntent.metadata?.connectedAccountId || null,
    };
    if (draft.status !== 'open' || draft.isPaid) {
      await this.refundUnusableInvoicePayment(draft, paymentIntent.id, connectInfo.settledViaConnect, 'the invoice was already settled or closed');
      return;
    }
    if (typeof paymentIntent.amount === 'number' && paymentIntent.amount !== toStripeAmount(draft.total, draft.currency)) {
      await this.refundUnusableInvoicePayment(draft, paymentIntent.id, connectInfo.settledViaConnect, 'the invoice total changed after the payment was started');
      return;
    }

    const claim: any = await this.repos.draftOrderModel.updateOne(
      { _id: draftOrderId, status: 'open', $or: [{ invoiceClaimedAt: null }, { invoiceClaimedAt: { $lt: new Date(Date.now() - 2 * 60_000) } }] },
      { $set: { invoiceClaimedAt: new Date() } },
    );
    // Another delivery is working on it: fail so the sender tries again later.
    if (claim?.modifiedCount === 0) throw new BadRequestException('This invoice payment is already being processed');

    try {
      await this.ensureCustomerForDraft(draft);
      // Marked paid only after the order exists, so a failure here is retried instead of being skipped as "already paid".
      await this.complete(draft.storeId, draft.sellerId, draftOrderId, connectInfo);
    } catch (err: any) {
      await this.repos.draftOrderModel.updateOne({ _id: draftOrderId }, { $set: { invoiceClaimedAt: null } });
      if (!(err instanceof BadRequestException)) throw err;
      // It can never succeed (for example the stock is gone): give the money back.
      await this.refundUnusableInvoicePayment(draft, paymentIntent.id, connectInfo.settledViaConnect, err.message);
      return;
    }
    await this.repos.draftOrderModel.updateOne(
      { _id: draftOrderId },
      { $set: { isPaid: true, paidAt: new Date(), invoicePaidAt: new Date(), invoiceIntentId: paymentIntent.id } },
    );

    await this.activityLogService.log({
      storeId: draft.storeId, category: 'orders', action: 'draft_order_invoice_paid',
      description: `Customer paid invoice online — draft order converted to a real order`,
      actorId: draft.customerId ?? 'customer', actorRole: 'user', targetId: draftOrderId, targetType: 'draft_order',
    });
  }

  /** The buyer paid an invoice that can no longer become an order: refund it in full (stable key, never twice). */
  private async refundUnusableInvoicePayment(draft: any, paymentIntentId: string, viaConnect: boolean, reason: string) {
    await this.assertStripeConfigured().refunds.create(
      { payment_intent: paymentIntentId, ...(viaConnect ? { reverse_transfer: true, refund_application_fee: true } : {}) },
      { idempotencyKey: `draft-invoice-refund-${paymentIntentId}` },
    );
    await this.activityLogService.log({
      storeId: draft.storeId, category: 'finance', action: 'draft_invoice_payment_refunded',
      description: `An invoice payment was refunded in full and no order was created: ${reason}`,
      actorId: 'system', actorRole: 'system', isSecurityAlert: true, targetId: String(draft._id), targetType: 'draft_order',
    });
  }

  /** Real, independent "payment collected" action — records that the
   *  seller has actually collected payment (cash/bank transfer/etc.) for
   *  this open draft, WITHOUT converting it into an Order. Previously this
   *  state didn't exist at all: `complete()` force-marked every resulting
   *  Order as paid regardless of whether money had actually changed hands.
   *  A draft can still be completed while unpaid (see `complete()`) — this
   *  is what lets the seller record payment as its own real step first. */
  async markAsPaid(storeId: string, sellerId: string, id: string) {
    const draft = await this.getOwned(storeId, sellerId, id);
    if (draft.status !== 'open') throw new BadRequestException('Only an open draft order can be marked as paid.');
    if (draft.isPaid) throw new BadRequestException('This draft order is already marked as paid.');
    return this.repos.draftOrderModel.findByIdAndUpdate(id, { $set: { isPaid: true, paidAt: new Date() } }, { new: true }).lean();
  }

  /** Customer lookup for attaching to a draft order — scoped to THIS store's own customers (people who ordered
   *  from it, were sold to at its POS, or were added as its customers). It used to search every user on the
   *  platform, which let any seller enumerate other stores' buyers. Route and response shape are unchanged. */
  async searchCustomers(storeId: string, sellerId: string, q: string) {
    await verifyStoreOwnershipStrict(this.repos.storeModel, storeId, sellerId);
    return searchStoreCustomers(this.repos as any, storeId, q);
  }

  /** Converts an `open` draft (a registered customer, or a guest with an email — the account is created here) into a
   *  real `Order` + `SellerOrder` — real stock decrement (same atomic
   *  guarded pattern PaymentService uses for a normal checkout), real
   *  purchaseCount increment, real ActivityLog entry. Deliberately does NOT
   *  run through the buyer checkout pipeline (coupons/campaigns/FX
   *  conversion/shipping-zone resolution) — a merchant-created order is
   *  manually priced by the seller, exactly like Shopify's own Draft
   *  Orders; forcing it through that pipeline would mean re-deriving prices
   *  the seller explicitly set on purpose. */
  async complete(
    storeId: string,
    sellerId: string,
    id: string,
    connectInfo?: { settledViaConnect: boolean; connectedAccountId: string | null },
  ) {
    const draft = await this.getOwned(storeId, sellerId, id);
    if (draft.status !== 'open') throw new BadRequestException('This draft order was already completed or cancelled.');
    if (draft.items.length === 0) throw new BadRequestException('This draft order has no items.');
    // A guest draft (typed name + email, no account) gets its customer account now, so the order has an owner.
    if (!(draft as any).customerId) {
      if (!EMAIL_RX.test(String(draft.customerEmail ?? '').trim())) {
        throw new BadRequestException("Add the customer's email address (or pick a registered customer) before completing this order.");
      }
      await this.ensureCustomerForDraft(draft);
    }

    const physicalItems = draft.items.filter((i: any) => i.type === 'physical');
    const digitalItems = draft.items.filter((i: any) => i.type !== 'physical');

    // Atomic stock decrement, physical items only — a Draft Order is
    // completed (fulfilled) instantly, same as a POS sale, so this decrements
    // real `stock` directly rather than reserving via `committedStock` (that
    // model is only for checkout's pending-until-shipped online orders — see
    // ProductVariant.committedStock's doc comment). Guarded against real
    // availability (`stock - committedStock`) so a Draft Order can't oversell
    // stock already reserved by a pending online order.
    const decremented: { variantId: string; quantity: number }[] = [];
    // Bundles: take the COMPONENTS' stock (qty x component qty); the order line keeps a snapshot of them.
    const bundleProducts: any[] = await this.repos.productModel.find({ _id: { $in: physicalItems.map((i: any) => i.productId) }, storeId, isBundle: true }).select('bundleComponents').lean();
    const bundleByProduct = new Map(bundleProducts.map((b) => [String(b._id), (b.bundleComponents ?? []) as any[]]));
    const stockItems = physicalItems.flatMap((i: any) => {
      const comps = bundleByProduct.get(String(i.productId));
      return comps && comps.length > 0 ? comps.map((c: any) => ({ variantId: String(c.variantId), quantity: c.quantity * i.quantity, name: c.name ?? i.name })) : [i];
    }).filter((i: any) => !i.custom);
    for (const item of stockItems) {
      const variant = await this.repos.productVariantModel.findOne({ _id: item.variantId, isDelete: false }).select('unlimitedStock').lean();
      if (!variant || (variant as any).unlimitedStock) continue;
      const res = await this.repos.productVariantModel.updateOne(
        {
          _id: item.variantId,
          isDelete: false,
          $expr: { $gte: [AVAILABLE_STOCK_EXPR, item.quantity] },
        },
        { $inc: { stock: -item.quantity } },
      );
      if (res.modifiedCount === 0) {
        for (const d of decremented) {
          await this.repos.productVariantModel.updateOne({ _id: d.variantId }, { $inc: { stock: d.quantity } });
          await restoreLocationStock(this.repos, d.variantId, d.quantity);
        }
        throw new BadRequestException(`Stock not available for item: ${item.name}`);
      }
      await drainLocationStock(this.repos, String(item.variantId), item.quantity);
      decremented.push({ variantId: item.variantId, quantity: item.quantity });
    }

    const toOrderItem = (i: any) => ({
      productId: i.productId, variantId: i.variantId ?? null, custom: !!i.custom, type: i.type, productType: i.type,
      name: i.name, image: i.image, sku: i.sku, options: i.options, licenseType: null,
      quantity: i.quantity, price: i.unitPrice, totalPrice: round(i.unitPrice * i.quantity),
      bundleComponents: (bundleByProduct.get(String(i.productId)) ?? []).map((c: any) => ({ productId: c.productId, variantId: c.variantId, quantity: c.quantity, name: c.name ?? null })),
      status: 'pending',
    });

    // The draft's discount is spread over the lines by value; the last line takes the rounding remainder.
    const orderItems = draft.items.map(toOrderItem);
    const discount = round(draft.discountAmount ?? 0);
    const gross = orderItems.reduce((sum, i) => sum + i.totalPrice, 0);
    let remaining = discount;
    orderItems.forEach((line: any, index: number) => {
      if (!(discount > 0) || !(gross > 0)) return;
      const share = index === orderItems.length - 1 ? remaining : round(Math.min(remaining, (discount * line.totalPrice) / gross));
      remaining = round(remaining - share);
      line.couponDiscountUSD = share;
      line.totalPrice = round(line.totalPrice - share);
    });
    const netSubtotal = round(draft.subtotal - discount);

    const sellerOrder = {
      sellerId,
      storeId,
      fulfillmentType: physicalItems.length > 0 && digitalItems.length > 0 ? 'mixed' : physicalItems.length > 0 ? 'physical' : 'digital',
      items: orderItems,
      subtotal: netSubtotal,
      taxAmount: draft.taxAmount ?? 0,
      includedTaxAmount: (draft as any).includedTaxAmount ?? 0,
      status: 'pending',
      // Set only when this completion is the direct result of a real online
      // Stripe invoice payment (see finalizeInvoicePayment) — lets
      // OrdersService.recordSale's ledger-credit guard skip this sellerOrder
      // exactly like it already does for a normal Connect-routed checkout,
      // since the money already landed directly in the seller's own account.
      settledViaConnect: connectInfo?.settledViaConnect ?? false,
      stripeConnectedAccountId: connectInfo?.connectedAccountId ?? null,
      stockAlreadyDeducted: true, // stock was decremented above — the ship step must not do it again
    };

    // The resulting Order's payment state is derived from whether the
    // seller actually recorded payment — never force-set to 'paid'
    // regardless of reality. A real online Stripe invoice payment
    // (connectInfo present) is a genuine card payment, not a manual
    // bank-transfer confirmation, so it's recorded as such; an unpaid draft
    // can still be completed (fulfilled now, paid later, e.g.
    // invoice-on-delivery) — 'pending_verification' is the same real
    // convention the manual-bank-transfer checkout path already uses for
    // "awaiting confirmation."
    const b2bSnap: any = (draft as any).b2b;
    const onTerms = !!(b2bSnap?.companyId && b2bSnap.paymentTerms && !connectInfo && !draft.isPaid);
    const paymentInfo = onTerms
      // Wholesale draft on the company's payment terms: unpaid, tracked as a receivable (installments, reminders, credit notes).
      ? { paymentType: 'b2b_terms', paymentStatus: 'unpaid', isPaid: false, paidAt: null }
      : connectInfo
      ? { paymentType: 'stripe', paymentStatus: 'paid', isPaid: true, paidAt: draft.paidAt ?? new Date() }
      : draft.isPaid
        ? { paymentType: 'manual_bank_transfer', paymentStatus: 'paid', isPaid: true, paidAt: draft.paidAt ?? new Date() }
        : { paymentType: 'manual_bank_transfer', paymentStatus: 'pending_verification', isPaid: false, paidAt: null };

    // Phase 0 — currency normalization: this order-creation path previously
    // always persisted `fxSnapshots: []` (no real Checkout backs a draft
    // order, so nothing ever populated it) — making every draft-converted
    // order in a non-USD currency permanently unconvertible to USD for
    // analytics (see Order.ratePerUSD). This IS a real "right now" event
    // (the draft is being converted to a real Order this instant, not a
    // historical backfill), so fetching a current snapshot here — the same
    // thing CheckoutService does at real checkout time — is legitimate, not
    // a guess. `buildSnapshots` short-circuits to `ratePerUSD: 1` for USD.
    const draftFxSnapshots = await this.exchangeRateService.buildSnapshots([draft.currency]);
    const draftRatePerUSD = draft.currency === 'USD'
      ? 1
      : (draftFxSnapshots.find((s: any) => s.currency === draft.currency)?.ratePerUSD ?? null);

    const orderNumber = `ORD-${Date.now()}-${Math.floor(Math.random() * 9000 + 1000)}`;
    const order = await this.repos.orderModel.create({
      orderNumber,
      userId: String((draft as any).customerId), // set above: the draft's own customer, or the one just created for a guest
      // No real Checkout doc backs a manually-created draft order — this is
      // a stable, clearly-prefixed reference back to the draft it came from,
      // never confused with a real Checkout ObjectId.
      checkoutId: `draft-${draft._id.toString()}`,
      currency: draft.currency,
      fxSnapshots: draftFxSnapshots,
      ratePerUSD: draftRatePerUSD,
      sellerOrders: [{ ...sellerOrder, shippingFee: draft.shippingAmount }],
      shippingAddress: draft.shippingAddress ?? null,
      subtotal: netSubtotal,
      shippingFee: draft.shippingAmount,
      taxAmount: draft.taxAmount,
      includedTaxAmount: (draft as any).includedTaxAmount ?? 0,
      couponDiscountTotal: draft.discountAmount,
      totalAmount: draft.total,
      paymentTerms: draft.paymentTerms ?? null,
      dueDate: draft.dueDate ?? null,
      ...paymentInfo,
      orderStatus: 'processing',
      b2b: b2bSnap?.companyId ? buildOrderB2B(b2bSnap, { total: draft.total, currency: draft.currency }, { withTerms: onTerms }) : null,
    });

    for (const item of draft.items) {
      await this.repos.productModel.updateOne({ _id: item.productId }, { $inc: { purchaseCount: item.quantity } });
    }

    // Finance ledger: a draft order is paid to the seller directly (their own Stripe via Connect, or outside the platform),
    // so — like a checkout order — its sale is recorded now, not when the seller later marks it completed.
    try {
      const draftTax = Number(draft.taxAmount) || 0;
      await this.financeService.recordSale(
        storeId, sellerId, order._id.toString(), round(netSubtotal + draftTax),
        `Sale — Order #${orderNumber}`, 0, null, String(draft.currency || 'USD').toUpperCase(),
        paymentInfo.paymentType, !!sellerOrder.settledViaConnect, draftTax, true,
      );
    } catch (e: any) {
      console.error('Finance recordSale failed (draft order):', e?.message);
    }

    await this.repos.draftOrderModel.updateOne(
      { _id: id },
      { $set: { status: 'completed', orderId: order._id.toString(), orderNumber, completedAt: new Date() } },
    );

    await this.activityLogService.log({
      storeId, category: 'orders', action: 'draft_order_completed',
      description: `Draft order converted to order #${orderNumber}`,
      actorId: sellerId, actorRole: 'seller', targetId: order._id.toString(), targetType: 'order',
    });

    return { draftOrderId: id, orderId: order._id.toString(), orderNumber };
  }
}
