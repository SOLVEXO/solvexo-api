/* eslint-disable prettier/prettier */
import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

/**
 * G6.2 — what this backend can do, for the till's feature detection. The app probes this ONE route on every start, after re-login and after a
 * store switch: the answer (or this route being absent, as on the G5.1 backend) decides which features it shows — never an ordinary 404 of some
 * resource. Static, no store or user data, no parameters (so it can never answer "resource not found"). Public and throttled.
 * Add a feature key here when a new till feature needs a backend that has it; never remove one while older apps may rely on it.
 */
export const POS_CAPABILITIES = {
  contract: 1,
  /** backend release of the POS work (1 = G1–G5.1 on main at c889af0; 2 = G5.2 onward) */
  release: 2,
  features: [
    'productPage', // G5.2 product page + edit
    'receiptDelivery', // G5.3 e-mail / SMS receipts
    'connectors', // G5.4 connectors read + Payments setup
    'cardExternalTerminal', // G5.4
    'fiscal', // G5.5 fiscal block
    'receiptLogo', // G5.6
    'rolePresets', // G5.6
    'integrations', // G5.7 Integrations screen, accounting export
    'apiKeys', // G5.7
    'fiscalContract', // G6.1 contract v1 (display lines, message, willRetry, logo)
    'fiscalIssues', // G6.1 issues + owner retry
    'connectorUi', // G6.1 connectors.ui
    'labelTemplates', // P3 per-store label designs synced to every till (GET/PUT store/label-templates)
    'labelSizes', // saved custom label sizes ride along with the templates; template sizes may have 0.1 mm precision
    'barcodeGenerate', // P2 in-store EAN-13 generate (one / bulk with dry run) + typed-barcode check (POST catalog-admin/barcodes/...)
    'localFirstSales', // L1 sales may be sent with localFirst=true (sold price accepted + structured price-difference record + owner alert)
    'salesBatch', // L1 POST sales/batch
    'pricingSync', // L1.1 GET catalog-admin/price-books/:storeId/sync (price books + customer assignments)
    'deltaSync', // L1 GET sync/:storeId/catalog?updatedSince=
    'exchanges', // L2 POST sales/:saleId/exchange (returned items + new sale, one linked pair, idempotent)
    'customersSync', // L2.1 GET customers/sync/:storeId (keyset delta of the till's customer cache, tombstones, last-known balances)
    'offlineApproval', // L2.3 GET offline-approvers/:storeId (verifier sync), offapp.* approver tokens, GET offline-approvals/:storeId (owner review)
    'offlineLogin', // FIX-10: offlogin.* tokens (employee PIN sign-in on a till with no internet); createSale `offlineLogin` proof, re-judged at sync
    'returnedSync', // L2.3 GET sales/returned/:storeId?since= (returned quantities of recent sales)
    'onlineOrders', // L3 GET/POST api/pos/online-orders/:storeId (list delta, lookup by number/QR, status stages, till-created orders, return at the till)
    'tillPush', // L3.2 POST api/pos/devices/me/push-token (FCM token of this till; "New online order" pushes)
    'courierOrders', // L3.4 GET online-orders?scope=all (every storefront order incl. courier), courier stages with tracking
    'giftCards', // L5 api/pos/gift-cards/:storeId balance/sell/activate/topup/redeem/reverse (online-only tender)
    'promotions', // L5 GET api/pos/sync/:storeId/promotions (automatic promotions cache: bogo, tiers, bundle, time window)
    'homeGrid', // L6 GET/PUT api/pos/store/home-grid/:storeId (+ /suggestions): custom sell-screen tiles per store / register
    'variantWeightEdit', // FIX-10: PATCH catalog-admin variant accepts soldByWeight (create/add-variant already did)
    'scale', // L7 GET/PUT api/pos/store/scale/:storeId: weighing-scale label rules + collision report; variants may be soldByWeight (fractional qty)
    'customerDisplay', // L4 PUT/GET api/pos/display/:storeId/:pairId: server relay for the customer-facing display
    'insightsEmail', // L11 GET/PUT api/pos/insights/:storeId/email: owner opt-in end-of-day e-mail
    'insights', // L11 GET api/pos/insights/:storeId (+ /summary): best sellers, reorder, slow movers, dead stock, margin alerts, daily summary
    'fleet', // L12 POST api/pos/fleet/heartbeat (+ remote sign-out answer), GET api/pos/fleet/whats-new, owner fleet list
    'restaurantVoid', // FIX-4 POST api/pos/store/restaurant/:storeId/kitchen-void (audit of a manager-approved void of a sent line)
    'restaurant', // L8 GET/PUT api/pos/store/restaurant/:storeId (floor plan, kitchen stations, courses)
    'priceDifferences', // L1 GET reports/price-differences/:storeId + settings priceDifference threshold
    'owner-reauth-google', // G6.7 owner unlock with a fresh Google/Apple ID token (POST /api/auth/login with authProvider) + reauthMethods on seller responses
  ],
} as const;

@ApiTags('POS capabilities')
@Controller('api/pos/capabilities')
export class PosCapabilitiesController {
  @Get()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  capabilities() {
    return { success: true, data: POS_CAPABILITIES };
  }
}
