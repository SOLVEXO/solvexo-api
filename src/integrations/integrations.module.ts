/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { StripeConnectModule } from '../stripe-connect/stripe-connect.module';
import { PaymentModule } from '../payment/payment.module';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { SafepayPaymentProvider } from './providers/safepay.provider';
import { StripePaymentProvider } from './providers/stripe-integration.provider';
import { JazzCashPaymentProvider } from './providers/jazzcash.provider';
import { PayFastPaymentProvider } from './providers/payfast.provider';
import { EasypaisaPaymentProvider } from './providers/easypaisa.provider';
import { StripeOwnPaymentProvider } from './providers/stripe-own.provider';
import { StripeStandardPaymentProvider } from './providers/stripe-standard.provider';
import { PayPalPaymentProvider } from './providers/paypal.provider';
import { RazorpayPaymentProvider } from './providers/razorpay.provider';
import { QisstpayPaymentProvider } from './providers/qisstpay.provider';
import { PaystackPaymentProvider } from './providers/paystack.provider';
import { FlutterwavePaymentProvider } from './providers/flutterwave.provider';
import { MolliePaymentProvider } from './providers/mollie.provider';
import { WhatsAppCloudProvider } from './providers/whatsapp-cloud.provider';
import { PaymentProviderRegistry } from './payment-provider.registry';
import { IntegrationWebhookEventService } from './integration-webhook-event.service';
import { WhatsAppSenderService } from './whatsapp-sender.service';
import { WhatsAppInboxService } from './whatsapp-inbox.service';
import { WhatsAppInboxController } from './whatsapp-inbox.controller';
import { WhatsAppChatMessage, WhatsAppChatMessageSchema } from './schemas/whatsapp-chat-message.schema';
import { WhatsAppSetupService } from './whatsapp-setup.service';
import { MongooseModule } from '@nestjs/mongoose';
import { WhatsAppSendLog, WhatsAppSendLogSchema } from './schemas/whatsapp-send-log.schema';
import { MessagingConsent, MessagingConsentSchema } from '../messaging-channels/messaging.schema';
import { StoreIntegrationsService } from './store-integrations.service';
import { CheckoutPaymentMethodsService } from './checkout-payment-methods.service';
import { StuckGatewayPaymentsService } from './stuck-gateway-payments.service';
import { PaymentWebhooksController } from './webhooks/payment-webhooks.controller';
import { WhatsAppWebhookController } from './webhooks/whatsapp-webhook.controller';
import { SellerIntegrationsController } from './seller-integrations.controller';
import { BuyerCheckoutPaymentsController } from './buyer-checkout-payments.controller';
import { COURIER_PROVIDERS, CourierProviderRegistry } from './couriers/courier-provider.registry';
import { PostexCourierProvider } from './couriers/providers/postex.provider';
import { LeopardsCourierProvider } from './couriers/providers/leopards.provider';
import { TcsCourierProvider } from './couriers/providers/tcs.provider';
import { TraxCourierProvider } from './couriers/providers/trax.provider';
import { MnpCourierProvider } from './couriers/providers/mnp.provider';
import { BlueexCourierProvider } from './couriers/providers/blueex.provider';
import { CallcourierCourierProvider } from './couriers/providers/callcourier.provider';
import { SwyftCourierProvider } from './couriers/providers/swyft.provider';
import { DaewooFastexCourierProvider } from './couriers/providers/daewoo_fastex.provider';
import { CourierService } from './couriers/courier.service';
import { CourierWebhooksController } from './couriers/courier-webhooks.controller';
import { TaxService } from '../tax/tax.service';
import { ShippingRatesService } from '../shipping-rates/shipping-rates.service';

// AuthModule + RedisModule are required here because SellerIntegrationsController
// uses JwtAuthGuard — see NotificationsModule's doc comment for why both are
// needed even though nothing here calls AuthService directly.
@Module({
  imports: [
    StripeConnectModule, PaymentModule, AuthModule, RedisModule,
    MongooseModule.forFeature([{ name: WhatsAppSendLog.name, schema: WhatsAppSendLogSchema }, { name: WhatsAppChatMessage.name, schema: WhatsAppChatMessageSchema }, { name: MessagingConsent.name, schema: MessagingConsentSchema }]),
  ],
  controllers: [
    PaymentWebhooksController,
    WhatsAppWebhookController, WhatsAppInboxController,
    SellerIntegrationsController,
    CourierWebhooksController,
    BuyerCheckoutPaymentsController,
  ],
  providers: [
    SafepayPaymentProvider,
    JazzCashPaymentProvider,
    PayFastPaymentProvider,
    EasypaisaPaymentProvider,
    StripeOwnPaymentProvider,
    StripeStandardPaymentProvider,
    PayPalPaymentProvider,
    RazorpayPaymentProvider,
    QisstpayPaymentProvider,
    PaystackPaymentProvider,
    FlutterwavePaymentProvider,
    MolliePaymentProvider,
    StripePaymentProvider,
    WhatsAppCloudProvider,
    PaymentProviderRegistry,
    // Couriers: adding one = a new adapter class + one entry in this list (see docs/courier-module.md).
    {
      provide: COURIER_PROVIDERS,
      useFactory: () => [
        new PostexCourierProvider(), new LeopardsCourierProvider(), new TcsCourierProvider(), new TraxCourierProvider(),
        new MnpCourierProvider(), new BlueexCourierProvider(), new CallcourierCourierProvider(), new SwyftCourierProvider(),
        new DaewooFastexCourierProvider(),
      ],
    },
    CourierProviderRegistry,
    CourierService,
    IntegrationWebhookEventService,
    WhatsAppSenderService,
    WhatsAppInboxService,
    WhatsAppSetupService,
    StoreIntegrationsService,
    CheckoutPaymentMethodsService,
    StuckGatewayPaymentsService,
    TaxService,
    ShippingRatesService,
  ],
  exports: [PaymentProviderRegistry, CourierProviderRegistry, CourierService, StuckGatewayPaymentsService, IntegrationWebhookEventService, WhatsAppCloudProvider, WhatsAppSenderService, TaxService, ShippingRatesService],
})
export class IntegrationsModule {}
