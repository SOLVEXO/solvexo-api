import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { FxSnapshot, FxSnapshotSchema } from '../exchange-rate/schemas/exchange-rate.schema';
import { GATEWAY_PAYMENT_TYPES } from '../integrations/payment-provider-catalog';

export type PaymentTransactionDocument = HydratedDocument<PaymentTransaction>;

@Schema({ timestamps: true })
export class PaymentTransaction {
  @Prop({ type: String, required: true, index: true })
  userId: string;

  @Prop({ type: String, required: true, index: true })
  checkoutId: string;

  // ek payment se bane saare orders (physical + digital)
  @Prop({ type: [String], default: [] })
  orderIds: string[];

  @Prop({ enum: ['cash_on_delivery', 'stripe', 'manual_bank_transfer', 'manual', 'store_credit', 'free', 'b2b_terms', ...GATEWAY_PAYMENT_TYPES], required: true })
  paymentType: string;

  @Prop({ required: true })
  amount: number;

  // Copied verbatim from Order.currency/Checkout.currency at the point this
  // transaction is created — no schema-level default anymore. Existing
  // historical transactions keep whatever value (including the old
  // implicit 'USD' default, or none at all for rows predating this field)
  // they already have, forever.
  @Prop({ type: String })
  currency: string;

  // Copied verbatim from the parent Checkout/Order's fxSnapshots — see
  // Checkout.fxSnapshots' comment. Refund reversal reads this, never
  // today's ExchangeRate table.
  @Prop({ type: [FxSnapshotSchema], default: [] })
  fxSnapshots: FxSnapshot[];

  // 'digital_only' = this Stripe charge covers only a mixed checkout's
  // digital-items subtotal; the physical portion is settled via COD once
  // this payment succeeds. 'full' = charge covers the whole checkout.
  @Prop({ enum: ['full', 'digital_only'], default: 'full' })
  paymentScope: string;

  // 'authorized' — real Stripe manual-capture flow only: the PaymentIntent
  // reached `requires_capture` (card authorized, not yet charged) and the
  // order was already created from it (see PaymentService's
  // `payment_intent.amount_capturable_updated` handler). Moves to
  // 'completed' once actually captured (Stripe re-fires
  // `payment_intent.succeeded` on capture, handled by the same
  // `finalizePaymentIntent` every automatic-capture charge already uses).
  @Prop({
    enum: ['pending', 'authorized', 'completed', 'failed', 'refunded'],
    default: 'pending',
    index: true,
  })
  status: string;

  @Prop({ type: String, default: null })
  stripePaymentIntentId: string | null;

  // Generic equivalent of `stripePaymentIntentId` for the new per-store
  // gateway module (`src/integrations`) — Safepay's tracker token today,
  // any future non-Stripe provider's own session id tomorrow. Populated by
  // `CheckoutPaymentMethodsService.initiatePayment`, looked up by
  // `PaymentService.finalizeGatewayPayment`/`failGatewayPayment` when that
  // gateway's webhook reports the outcome (see PaymentWebhooksController).
  @Prop({ type: String, default: null, index: true })
  providerSessionId: string | null;

  // The gateway's own id of the successful charge/capture (PayPal capture id, Razorpay payment id, Stripe payment intent...).
  // Set when the payment is finalized; refunds go through it (falls back to providerSessionId when a gateway uses one id).
  @Prop({ type: String, default: null })
  providerPaymentId: string | null;

  // Refunds sent through a gateway's own refund API (non-Stripe gateways). One entry per idempotency key, so a retried
  // refund call can never pay the buyer twice; an entry is removed again when the gateway rejected the refund.
  @Prop({ type: [{ key: String, amount: Number, refundId: String, status: String, at: Date, _id: false }], default: [] })
  gatewayRefunds: { key: string; amount: number; refundId: string; status: string; at: Date }[];

  // Storefront page the buyer is sent back to after a gateway that POSTs the result to OUR return route
  // (JazzCash). Set by CheckoutPaymentMethodsService.initiatePayment; read only by the return redirect.
  @Prop({ type: String, default: null })
  returnUrl: string | null;

  // Custom manual payment method name (paymentType 'manual').
  @Prop({ type: String, default: null })
  paymentMethodName: string | null;

  // Set only when this charge was routed directly to a seller's own
  // connected Stripe account (StripeConnectService) instead of the
  // platform's shared account — see PaymentService.initiatePayment's
  // single-store-checkout gate. Refunds against this transaction must pass
  // `reverse_transfer`/`refund_application_fee` (see refundStripePaymentIntent),
  // and the ledger reversal in reverseSellerLedgerForOrders is skipped for
  // this order's sellerOrders — nothing was ever credited to the internal
  // ledger for a Connect-settled sale in the first place (see
  // OrdersService's recordSale gate on SellerOrder.settledViaConnect).
  @Prop({ type: Boolean, default: false })
  settledViaConnect: boolean;

  @Prop({ type: String, default: null })
  stripeConnectedAccountId: string | null;

  // The Stripe application fee taken on this destination charge (card-network cost pass-through + any custom per-seller
  // rate), in MAJOR units of `currency`. Shown to the seller as a card fee in their finance ledger.
  @Prop({ type: Number, default: 0 })
  applicationFeeAmount: number;

  @Prop({ type: String, default: null })
  stripeClientSecret: string | null;

  @Prop({ type: Date, default: null })
  paidAt: Date | null;

  // Cumulative amount refunded against this charge so far (Stripe's
  // `charge.amount_refunded` is itself cumulative) — tracked so a repeated
  // `charge.refunded` webhook delivery (or a second partial refund) only
  // reverses the NEW delta against seller balances, never the whole amount
  // again. See PaymentService.handleChargeRefunded.
  @Prop({ type: Number, default: 0 })
  amountRefunded: number;

  // Stripe dispute ids already reversed against seller balances — replay
  // protection for `charge.dispute.created` redeliveries.
  @Prop({ type: [String], default: [] })
  disputedChargeIds: string[];

  // Real, per-dispute lifecycle tracking — separate from `disputedChargeIds`
  // above (that one is purely a replay guard for the ledger reversal and
  // never changes after creation). This is what lets the seller dashboard
  // show a genuine "N order(s) need your dispute response" task (mirrors
  // Shopify Home's "Submit evidence for chargebacks" order task) instead of
  // only silently reversing the ledger with no actionable surface for the
  // seller. `storeIds` is resolved ONCE at creation (via each affected
  // order's own `sellerOrders[].storeId` — a multi-store cart's dispute can
  // affect more than one seller) so later queries are a plain indexed
  // lookup, never a per-request orders join.
  @Prop({
    type: [{
      _id: false,
      disputeId: { type: String, required: true },
      status: { type: String, required: true }, // Stripe's real values: needs_response | warning_needs_response | under_review | warning_under_review | won | lost | warning_closed | charge_refunded
      reason: { type: String, default: null },
      amount: { type: Number, default: 0 },
      currency: { type: String, default: 'USD' },
      storeIds: { type: [String], default: [] },
      evidenceDueBy: { type: Date, default: null },
      // Connect charges: what was pulled back from the seller, so a won dispute can return exactly that.
      transferReversalId: { type: String, default: null },
      reversedMinorAmount: { type: Number, default: 0 },
      transferCurrency: { type: String, default: null },
      transferDestination: { type: String, default: null },
      createdAt: { type: Date, default: Date.now },
      updatedAt: { type: Date, default: Date.now },
    }],
    default: [],
  })
  disputes: Array<{
    disputeId: string; status: string; reason: string | null; amount: number; currency: string;
    storeIds: string[]; evidenceDueBy: Date | null; createdAt: Date; updatedAt: Date;
  }>;

  // Stripe Radar's own real fraud-risk assessment for this charge — captured
  // from the `charge.succeeded` webhook's `outcome.risk_level` (Stripe runs
  // Radar automatically on every charge, no separate fraud-scoring system
  // needed here). Powers the seller dashboard's "N order(s) may need review"
  // task (mirrors Shopify Home's "Review high-risk orders"). Never
  // 'elevated'/'highest' without Stripe itself having flagged the charge —
  // this is real third-party fraud signal, not a heuristic invented here.
  @Prop({ type: String, enum: ['normal', 'elevated', 'highest', null], default: null })
  riskLevel: string | null;

  // Set once StuckGatewayPaymentsService has handled a gateway session whose result never arrived
  // (seller notified, or nothing left to do) — so the hourly check never alerts twice.
  @Prop({ type: Date, default: null })
  stuckAlertSentAt: Date | null;

  @Prop({ default: false })
  isDelete: boolean;

  createdAt?: Date;
  updatedAt?: Date;
}

export const PaymentTransactionSchema =
  SchemaFactory.createForClass(PaymentTransaction);

PaymentTransactionSchema.index({ userId: 1 });
PaymentTransactionSchema.index({ checkoutId: 1 });
PaymentTransactionSchema.index({ orderIds: 1 });
PaymentTransactionSchema.index({ stripePaymentIntentId: 1 });
// Backs the seller dashboard's "open dispute" task count — a plain lookup
// by store + open statuses, never a per-request orders join.
PaymentTransactionSchema.index({ 'disputes.storeIds': 1, 'disputes.status': 1 });
// AdminAnalyticsService#getPaymentBreakdown range-queries
// `{ isDelete: false, createdAt: { $gte, $lte } }` on this collection with no
// index at all today (a full collection scan for every Payments-tab load).
// isDelete first, same reasoning as Order's compound index above.
PaymentTransactionSchema.index({ isDelete: 1, createdAt: -1 });
