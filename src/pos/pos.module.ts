import { PosReprintService } from './pos-reprint.service';
import { PosReprintController } from './pos-reprint.controller';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { CostVisibilityInterceptor } from './cost-visibility.interceptor';
import { forwardRef, Module } from '@nestjs/common';
import { PosController } from './pos.controller';
import { PosWebController } from './pos-web.controller';
import { PosWebOpsController } from './pos-web-ops.controller';
import { PosService } from './pos.service';
import { StoreLocationService } from './store-location.service';
import { AuthModule } from '@/auth/auth.module';
import { RedisModule } from '@/redis/redis.module';
import { AdminConfigModule } from '@/admin-config/admin-config.module';
import { FinanceModule } from '@/finance/finance.module';
import { InventoryModule } from '@/inventory/inventory.module';
import { PosPlansModule } from '@/pos-plans/pos-plans.module';
import { KybModule } from '@/kyb/kyb.module';
import { PaymentsCoreModule } from '@/payments-core/payments-core.module';
import { PosDeviceService } from './pos-device.service';
import { PosTokenRevocationService } from './pos-token-revocation.service';
import { PosReceiptService } from './pos-receipt.service';
import { PosCatalogService } from './pos-catalog.service';
import { PublicReceiptController } from './public-receipt.controller';
import { StockCountsModule } from '@/stock-counts/stock-counts.module';
import { PosAuthorizer } from './pos-authorizer.service';
import { PosInventoryService } from './pos-inventory.service';
import { PosInventoryController } from './pos-inventory.controller';
import { PosCustomerCore } from './pos-customer-core.service';
import { PosCustomersService } from './pos-customers.service';
import { PosCustomersController } from './pos-customers.controller';
import { PosSupplyService } from './pos-supply.service';
import { PosCashService } from './pos-cash.service';
import { PosTeamService } from './pos-team.service';
import { PosTeamController } from './pos-team.controller';
import { PosReportsService } from './pos-reports.service';
import { PosPermissionsStoreService } from './pos-permissions-store.service';
import { PosPermissionsStoreController } from './pos-permissions-store.controller';
import { PosAuditSealService } from './pos-audit-seal.service';
import { PosAuditController } from './pos-audit.controller';
import { PosStoreSettingsService } from './pos-store-settings.service';
import { PosProductEditController } from './pos-product-edit.controller';
import { PosReceiptDeliveryController } from './pos-receipt-delivery.controller';
import { PosReceiptDeliveryService } from './pos-receipt-delivery.service';
import { PosFiscalService } from './pos-fiscal.service';
import { PosConnectorsService } from './pos-connectors.service';
import { PosConnectorsController } from './pos-connectors.controller';
import { PosFiscalController } from './pos-fiscal.controller';
import { PosCapabilitiesController } from './pos-capabilities.controller';
import { PosApiKeysService } from './pos-api-keys.service';
import { PosApiKeysController } from './pos-api-keys.controller';
import { PosExtController, PosApiKeyGuard, PosApiKeyAuditInterceptor } from './pos-ext.controller';
import { EmailService } from '@/otp/services/email.service';
import { MessagingChannelsModule } from '@/messaging-channels/messaging-channels.module';
import { PosProductEditService } from './pos-product-edit.service';
import { PosCatalogAdminService } from './pos-catalog-admin.service';
import { PosCatalogAdminController } from './pos-catalog-admin.controller';
import { ProductsModule } from '@/products/product.module';
import { ProductVariantsModule } from '@/product-variants/product-variants.module';
import { categoryModule as CategoriesModule } from '@/categories/categories.module';
import { PosReportsController, PosStoreController } from './pos-reports.controller';
import { PosStoreSettingsController } from './pos-store-settings.controller';
import { PosCashController } from './pos-cash.controller';
import { UploadModule } from '@/upload/upload.module';
import { PosSupplyController } from './pos-supply.controller';
import { PosOnlineOrdersService } from './pos-online-orders.service';
import { PosOnlineOrdersController } from './pos-online-orders.controller';
import { MongooseModule } from '@nestjs/mongoose';
import { PosReleaseNote, PosReleaseNoteSchema } from './schemas/pos-release-note.schema';
import { PosFleetService } from './pos-fleet.service';
import { PosFleetController } from './pos-fleet.controller';
import { PosInsightsService } from './pos-insights.service';
import { PosInsightsController } from './pos-insights.controller';
import { PosDisplayService } from './pos-display.service';
import { PosDisplayController } from './pos-display.controller';
import { PosGiftCardsService } from './pos-gift-cards.service';
import { PosPromotionsService } from './pos-promotions.service';
import { PosGiftCardsController } from './pos-gift-cards.controller';
import { OrdersModule } from '@/orders/orders.module';
import { PurchaseOrdersModule } from '@/purchase-orders/purchase-orders.module';

@Module({
  imports: [MongooseModule.forFeature([{ name: PosReleaseNote.name, schema: PosReleaseNoteSchema }]), OrdersModule, AuthModule, RedisModule, MessagingChannelsModule, AdminConfigModule, FinanceModule, InventoryModule, PurchaseOrdersModule, UploadModule, ProductsModule, ProductVariantsModule, CategoriesModule, StockCountsModule, PosPlansModule, KybModule, forwardRef(() => PaymentsCoreModule)],
  controllers: [PosFleetController, PosInsightsController, PosDisplayController, PosGiftCardsController, PosOnlineOrdersController, PosController, PosWebController, PosWebOpsController, PublicReceiptController, PosInventoryController, PosCustomersController, PosSupplyController, PosCashController, PosTeamController, PosReportsController, PosStoreController, PosStoreSettingsController, PosPermissionsStoreController, PosAuditController, PosCatalogAdminController, PosProductEditController, PosReceiptDeliveryController, PosConnectorsController, PosFiscalController, PosCapabilitiesController, PosApiKeysController, PosExtController, PosReprintController],
  providers: [PosFleetService, PosInsightsService, PosDisplayService, PosGiftCardsService, PosPromotionsService, PosOnlineOrdersService, PosService, StoreLocationService, PosDeviceService, PosTokenRevocationService, PosReceiptService, PosCatalogService, PosAuthorizer, PosInventoryService, PosCustomerCore, PosCustomersService, PosSupplyService, PosCashService, PosTeamService, PosReportsService, PosPermissionsStoreService, PosAuditSealService, PosStoreSettingsService, PosCatalogAdminService, PosProductEditService, PosReceiptDeliveryService, PosFiscalService, PosConnectorsService, PosApiKeysService, PosApiKeyGuard, PosApiKeyAuditInterceptor, EmailService, PosReprintService,
    // G4.8: "hide costs from managers" for every POS response, in one place
    { provide: APP_INTERCEPTOR, useClass: CostVisibilityInterceptor }],
  exports: [PosService, PosAuthorizer, PosCashService, PosReportsService, PosSupplyService],
})
export class PosModule {}
