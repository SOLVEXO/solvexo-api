/* eslint-disable prettier/prettier */
/**
 * G4.8 — the declared TIER of every POS route that writes, or reads cost / settings data. `pos-route-tiers.spec.ts` enumerates every controller route at
 * test time and FAILS on such a route missing here (or on a stale entry), then writes the table to `pos/docs/pos-blueprint/ROUTE_TIERS.md`.
 *   owner              — the store owner's own session only (a registered till needs the owner's re-authentication)
 *   manager-with-limit — a manager (or the owner); some actions also have per-store approval limits
 *   cashier            — any PIN-signed employee (approval limits may still ask for a manager above them)
 *   public             — no PIN session (the device itself, PIN login / logout, public receipts)
 * The server enforces each route through the permission matrix / guards; this file is the declaration the test holds them to.
 */
export type PosTier = 'owner' | 'manager-with-limit' | 'cashier' | 'public';

export const POS_ROUTE_TIERS: Readonly<Record<string, PosTier>> = {
  'POST /api/pos/store/settings/:storeId/receipt-logo': 'owner', // G5.6: receipt logo upload (content-checked, resized, audited)
  'POST /api/pos/store/settings/:storeId/receipt-logo/remove': 'owner',
  'POST /api/pos/permissions/:storeId/preset': 'owner', // G5.6: apply a role preset (proposed presets; preview first; audited; version-guarded)
  'GET /api/pos/connectors/:storeId': 'cashier',
  'GET /api/pos/fiscal/:storeId/issues': 'manager-with-limit', // G6.1: fiscal documents that need attention
  'POST /api/pos/fiscal/:storeId/retry': 'owner',
  'GET /api/pos/capabilities': 'public', // G6.2: static feature list for the till's detection (no data)
  // G5.7: store API keys — managed by the owner only; the secret shown once, hashed, expiring, revocable
  'GET /api/pos/api-keys/:storeId': 'owner',
  'POST /api/pos/api-keys/:storeId': 'owner',
  'POST /api/pos/api-keys/:storeId/:keyId/revoke': 'owner',
  // G5.7: the read-only external API — no PIN session: a store API key (X-Api-Key, scoped, rate-limited per key, every use audited); never cost data
  'GET /api/pos/ext/v1/sales': 'public',
  'GET /api/pos/ext/v1/inventory': 'public',
  'GET /api/pos/ext/v1/accounting-export': 'public',
  'GET /api/pos/reports/accounting-export/:storeId': 'manager-with-limit', // G5.7: accounting CSV (cost columns obey hide-costs; audited) // G5.4/G5.7: provider-dependent feature switches + provider status (read-only; switches change via owner store settings)
  'POST /api/pos/receipt-delivery/:storeId/:saleId': 'cashier', // G5.3: the public link by e-mail / SMS (flags off by default; consent; rate-limited)
  // G5.2: the product page (cost stripped for managers when hidden) and editing an existing product
  'GET /api/pos/catalog-admin/products/:storeId/:productId': 'cashier',
  'PATCH /api/pos/catalog-admin/products/:storeId/:productId': 'manager-with-limit',
  'PATCH /api/pos/catalog-admin/products/:storeId/:productId/variants/:variantId': 'manager-with-limit',
  'POST /api/pos/catalog-admin/products/:storeId/:productId/images': 'manager-with-limit',
  'POST /api/pos/catalog-admin/products/:storeId/:productId/images/remove': 'manager-with-limit',
  'POST /api/pos/catalog-admin/products/:storeId/:productId/images/primary': 'manager-with-limit',
  'POST /api/pos/employees/:storeId/:employeeId/unlock-pin': 'owner', // from main: the owner unlocks a locked-out PIN (owner session only)
  // public receipt links: no auth by design — trust is the unguessable token / client key; rate-limited, one 404 for anything unknown
  'GET /r/:token': 'public',
  'GET /r/:token/invoice': 'public',
  'GET /r/:token/credit-note/:number': 'public',
  'GET /r/s/:store/:key': 'public', // G4.9 offline-buildable link (store public id + the sale's client key); "syncing" page until the sale arrives
  'GET /api/pos/audit-logs/:storeId': 'manager-with-limit',
  'GET /api/pos/offline-approvals/:storeId': 'manager-with-limit', // L2.3 owner review
  'POST /api/pos/offline-approvals/:storeId/report': 'cashier', // L2.3 a till reports an offline approval; the token itself is verified server-side
  // L3: online orders at the till. Moving an order along and creating one: any PIN-signed employee; cancel and return/refund inside them need a manager (own session or approver token)
  'POST /api/pos/gift-cards/:storeId/sell': 'cashier', // L5
  'POST /api/pos/gift-cards/:storeId/activate': 'cashier',
  'POST /api/pos/gift-cards/:storeId/topup': 'cashier',
  'POST /api/pos/gift-cards/:storeId/redeem': 'cashier',
  'POST /api/pos/gift-cards/:storeId/reverse': 'manager-with-limit', // L5: gives value back to a card
  'GET /api/pos/online-orders/:storeId': 'cashier',
  'GET /api/pos/online-orders/:storeId/lookup': 'cashier',
  'GET /api/pos/online-orders/:storeId/:orderId': 'cashier',
  'POST /api/pos/online-orders/:storeId': 'cashier',
  'POST /api/pos/online-orders/:storeId/:orderId/status': 'cashier',
  'POST /api/pos/online-orders/:storeId/:orderId/return': 'manager-with-limit',
  'GET /api/pos/audit/verify/:storeId': 'manager-with-limit',
  'GET /api/pos/cash/daybook/:storeId': 'cashier',
  'GET /api/pos/inventory/locations/:storeId': 'cashier', // G5.1: names / ids only, for the stock-list filter
  'POST /api/pos/cash/expenses/:storeId': 'cashier',
  'POST /api/pos/cash/expenses/:storeId/:id/decision': 'manager-with-limit',
  'POST /api/pos/cash/expenses/:storeId/:id/receipt': 'cashier',
  'POST /api/pos/cash/movements/:storeId': 'cashier',
  'POST /api/pos/cash/movements/:storeId/:requestId/receipt': 'cashier', // G5.1: the person who recorded it, or a manager (service-enforced)
  'GET /api/pos/catalog-admin/categories/:storeId': 'cashier',
  'POST /api/pos/catalog-admin/categories/:storeId': 'manager-with-limit',
  'PATCH /api/pos/catalog-admin/categories/:storeId/:id': 'manager-with-limit',
  'POST /api/pos/catalog-admin/categories/:storeId/:id/delete': 'manager-with-limit',
  'POST /api/pos/catalog-admin/import/:storeId': 'manager-with-limit',
  'GET /api/pos/catalog-admin/modifiers/:storeId': 'cashier',
  'POST /api/pos/catalog-admin/modifiers/:storeId': 'manager-with-limit',
  'PATCH /api/pos/catalog-admin/modifiers/:storeId/:id': 'manager-with-limit',
  'GET /api/pos/catalog-admin/price-books/:storeId': 'cashier',
  'GET /api/pos/catalog-admin/price-books/:storeId/sync': 'cashier', // L1.1
  'POST /api/pos/catalog-admin/price-books/:storeId': 'manager-with-limit',
  'PATCH /api/pos/catalog-admin/price-books/:storeId/:id': 'manager-with-limit',
  'POST /api/pos/catalog-admin/price-books/:storeId/customers/:customerId': 'manager-with-limit',
  'POST /api/pos/catalog-admin/products/:storeId': 'manager-with-limit',
  'POST /api/pos/catalog-admin/barcodes/:storeId/check': 'manager-with-limit', // P2: validate a typed barcode (shape, check digit, duplicate) — writes nothing
  'POST /api/pos/catalog-admin/barcodes/:storeId/variants/:variantId/generate': 'manager-with-limit', // P2: in-store EAN-13 for one variant, never overwrites, audited
  'POST /api/pos/catalog-admin/barcodes/:storeId/bulk-generate': 'manager-with-limit', // P2: dry run first (count), apply needs expectedCount; audited
  'POST /api/pos/catalog-admin/products/:storeId/:productId/variants': 'manager-with-limit',
  'POST /api/pos/catalog-admin/products/:storeId/:productId/variants/:variantId/archive': 'manager-with-limit',
  'PATCH /api/pos/catalog/:storeId/variants/:variantId': 'manager-with-limit',
  'POST /api/pos/catalog/:storeId/variants/:variantId/stock': 'manager-with-limit',
  'POST /api/pos/customers/:storeId': 'cashier',
  'PATCH /api/pos/customers/:storeId/:id': 'manager-with-limit',
  'POST /api/pos/customers/credit/:storeId/:id/adjust': 'manager-with-limit',
  'PATCH /api/pos/customers/loyalty/:storeId': 'owner',
  'GET /api/pos/dashboard/:storeId': 'cashier',
  'POST /api/pos/devices': 'owner',
  'POST /api/pos/devices/:storeId/:deviceId/revoke': 'owner',
  'POST /api/pos/devices/me/push-token': 'public',
  'POST /api/pos/push/test': 'manager-with-limit', // test push to this till (manager PIN)
  'POST /api/pos/fleet/heartbeat': 'public', // L12: the till reports itself (device token)
  'POST /api/pos/fleet/admin/release-notes': 'owner', // L12: platform admin only (permission content.manage)
  'PUT /api/pos/fleet/admin/release-notes/:id': 'owner',
  'DELETE /api/pos/fleet/admin/release-notes/:id': 'owner',
  'POST /api/pos/fleet/store/:storeId/:deviceId/logout': 'owner', // L12: owner's remote sign-out
  'POST /api/pos/devices/me/sign-out': 'public',
  'POST /api/pos/employees': 'owner',
  'DELETE /api/pos/employees/:employeeId': 'owner',
  'PATCH /api/pos/employees/:employeeId': 'owner',
  'DELETE /api/pos/employees/:storeId/:employeeId': 'owner',
  'PATCH /api/pos/employees/:storeId/:employeeId': 'owner',
  'POST /api/pos/employees/:storeId/:employeeId/reset-pin': 'owner',
  'GET /api/pos/inventory/:storeId': 'cashier',
  'GET /api/pos/inventory/:storeId/low-stock': 'cashier',
  'POST /api/pos/inventory/adjust/:storeId/:variantId': 'cashier',
  'GET /api/pos/inventory/counts/:storeId': 'cashier',
  'POST /api/pos/inventory/counts/:storeId': 'manager-with-limit',
  'GET /api/pos/inventory/counts/:storeId/:id': 'cashier',
  'POST /api/pos/inventory/counts/:storeId/:id/cancel': 'manager-with-limit',
  'GET /api/pos/inventory/counts/:storeId/:id/find': 'cashier',
  'POST /api/pos/inventory/counts/:storeId/:id/finish': 'manager-with-limit',
  'POST /api/pos/inventory/counts/:storeId/:id/items/:itemId': 'cashier',
  'GET /api/pos/inventory/expiry/:storeId': 'cashier',
  'GET /api/pos/inventory/limits/:storeId': 'manager-with-limit',
  'PATCH /api/pos/inventory/limits/:storeId': 'owner',
  'GET /api/pos/inventory/lookup/:storeId': 'cashier',
  'POST /api/pos/inventory/lots/:storeId/:lotId/write-off': 'manager-with-limit',
  'GET /api/pos/inventory/lots/:storeId/:variantId': 'cashier',
  'GET /api/pos/inventory/low-stock/:storeId': 'cashier',
  'GET /api/pos/inventory/movements/:storeId': 'cashier',
  'GET /api/pos/inventory/overview/:storeId': 'cashier',
  'GET /api/pos/inventory/stock/:storeId': 'cashier',
  'GET /api/pos/inventory/transfers/:storeId': 'cashier',
  'POST /api/pos/inventory/transfers/:storeId': 'manager-with-limit',
  'POST /api/pos/inventory/transfers/:storeId/:id/cancel': 'manager-with-limit',
  'POST /api/pos/inventory/transfers/:storeId/:id/receive': 'manager-with-limit',
  'GET /api/pos/inventory/variant/:storeId/:variantId': 'cashier',
  'POST /api/pos/locations/:storeId': 'owner',
  'DELETE /api/pos/locations/:storeId/:locationId': 'owner',
  'PATCH /api/pos/locations/:storeId/:locationId': 'owner',
  'POST /api/pos/locations/:storeId/import': 'owner',
  'POST /api/pos/offline-discards': 'manager-with-limit',
  'GET /api/pos/permissions/:storeId': 'manager-with-limit',
  'PUT /api/pos/permissions/:storeId': 'owner',
  'POST /api/pos/permissions/:storeId/reset': 'owner',
  'POST /api/pos/pin-login': 'public',
  'POST /api/pos/pin-logout': 'public',
  'GET /api/pos/products/:storeId': 'cashier',
  'GET /api/pos/products/barcode/:storeId/:barcode': 'cashier',
  'GET /api/pos/products/search': 'cashier',
  'POST /api/pos/registers/:storeId': 'owner',
  'DELETE /api/pos/registers/:storeId/:registerId': 'owner',
  'PATCH /api/pos/registers/:storeId/:registerId': 'owner',
  'GET /api/pos/reports/cashiers/:storeId': 'cashier',
  'GET /api/pos/reports/categories/:storeId': 'manager-with-limit',
  'GET /api/pos/reports/daily': 'manager-with-limit',
  'GET /api/pos/reports/daily/export': 'manager-with-limit',
  'GET /api/pos/reports/employee/:employeeId': 'manager-with-limit',
  'GET /api/pos/reports/hourly/:storeId': 'manager-with-limit',
  'GET /api/pos/reports/payments/:storeId': 'cashier',
  'GET /api/pos/reports/products/:storeId': 'manager-with-limit',
  'GET /api/pos/reports/profit/:storeId': 'manager-with-limit',
  'GET /api/pos/reports/pulse/:storeId': 'manager-with-limit',
  'GET /api/pos/reports/range': 'manager-with-limit',
  'GET /api/pos/reports/register/:registerId': 'manager-with-limit',
  'GET /api/pos/reports/sales/:storeId': 'manager-with-limit',
  'GET /api/pos/reports/tax/:storeId': 'manager-with-limit',
  'POST /api/pos/reprints/:storeId': 'cashier',
  'POST /api/pos/sales': 'cashier',
  'POST /api/pos/sales/batch': 'cashier',
  'GET /api/pos/sync/:storeId/catalog': 'cashier',
  'GET /api/pos/reports/price-differences/:storeId': 'manager-with-limit',
  'POST /api/pos/sales/:saleId/complete': 'cashier',
  'DELETE /api/pos/sales/:saleId/discard': 'cashier',
  'PATCH /api/pos/sales/:saleId/items': 'cashier',
  'POST /api/pos/sales/:saleId/receipt-link/revoke': 'manager-with-limit',
  'POST /api/pos/sales/:saleId/refund': 'cashier',
  'POST /api/pos/sales/:saleId/exchange': 'cashier', // L2: same rules as a return (cashier only when the store allows cashier returns, a manager above the limits / window)
  'POST /api/pos/sales/:saleId/resolve-review': 'manager-with-limit',
  'POST /api/pos/sales/:saleId/void': 'manager-with-limit',
  'POST /api/pos/sales/quote': 'cashier',
  'POST /api/pos/sessions/:sessionId/cash-adjustment': 'manager-with-limit',
  'POST /api/pos/sessions/:sessionId/force-close': 'owner',
  'POST /api/pos/sessions/close': 'cashier',
  'POST /api/pos/sessions/open': 'cashier',
  'GET /api/pos/settings/:storeId': 'cashier',
  'PATCH /api/pos/settings/:storeId': 'owner',
  'POST /api/pos/shifts/:storeId': 'owner',
  'DELETE /api/pos/shifts/:storeId/:shiftId': 'owner',
  'PATCH /api/pos/shifts/:storeId/:shiftId': 'owner',
  'GET /api/pos/store/settings/:storeId': 'manager-with-limit',
  'PATCH /api/pos/store/settings/:storeId': 'owner',
  'GET /api/pos/store/label-templates/:storeId': 'cashier', // P3: the store's label designs (read-only)
  'PUT /api/pos/store/label-templates/:storeId': 'manager-with-limit', // P3: replace the label designs (catalog.edit), audited
  'GET /api/pos/store/home-grid/:storeId': 'cashier', // L6: the store's sell-screen tiles (read-only)
  'PUT /api/pos/store/home-grid/:storeId': 'manager-with-limit', // L6: replace the tiles (catalog.edit), audited
  'GET /api/pos/store/home-grid/:storeId/suggestions': 'cashier', // L6: best sellers not pinned yet (read-only)
  'GET /api/pos/insights/:storeId/email': 'manager-with-limit', // L11 e-mail opt-in (owner edits: settings.store.edit)
  'PUT /api/pos/insights/:storeId/email': 'manager-with-limit',
  'PUT /api/pos/display/:storeId/:pairId': 'cashier', // L4 customer display relay: the till publishes its newest display state
  'GET /api/pos/display/:storeId/:pairId': 'cashier', // L4: the display long-polls it
  'GET /api/pos/store/scale/:storeId': 'cashier', // L7: the store's scale label rules + barcode collisions (read-only)
  'PUT /api/pos/store/scale/:storeId': 'manager-with-limit', // L7: replace the scale rules (catalog.edit), audited
  'GET /api/pos/store/restaurant/:storeId': 'cashier', // L8: floor plan + kitchen stations (read-only)
  'PUT /api/pos/store/restaurant/:storeId': 'owner', // L8: restaurant setup (settings.store.edit), audited
  'POST /api/pos/store/restaurant/:storeId/kitchen-void': 'manager-with-limit', // FIX-4: audit of a void of a line the kitchen already had (a manager's approver token is required)
  'GET /api/pos/store/branding/:storeId': 'cashier', // store name + logo as the web storefront shows them (read-only)
  'GET /api/pos/store/time-zone/:storeId': 'cashier',
  'PATCH /api/pos/store/time-zone/:storeId': 'owner',
  'GET /api/pos/supply/orders/:storeId': 'cashier',
  'POST /api/pos/supply/orders/:storeId': 'manager-with-limit',
  'GET /api/pos/supply/orders/:storeId/:id': 'cashier',
  'PATCH /api/pos/supply/orders/:storeId/:id': 'manager-with-limit',
  'POST /api/pos/supply/orders/:storeId/:id/approve': 'manager-with-limit',
  'POST /api/pos/supply/orders/:storeId/:id/cancel': 'manager-with-limit',
  'POST /api/pos/supply/orders/:storeId/:id/close-short': 'manager-with-limit',
  'POST /api/pos/supply/orders/:storeId/:id/send': 'manager-with-limit',
  'POST /api/pos/supply/orders/:storeId/from-low-stock': 'manager-with-limit',
  'GET /api/pos/supply/payables/:storeId': 'manager-with-limit',
  'GET /api/pos/supply/payables/:storeId/:id': 'manager-with-limit',
  'POST /api/pos/supply/payments/:storeId/:id': 'manager-with-limit',
  'GET /api/pos/supply/receipts/:storeId': 'manager-with-limit',
  'POST /api/pos/supply/receipts/:storeId': 'cashier',
  'GET /api/pos/supply/returns/:storeId': 'manager-with-limit',
  'POST /api/pos/supply/returns/:storeId': 'manager-with-limit',
  'GET /api/pos/supply/suppliers/:storeId': 'manager-with-limit',
  'POST /api/pos/supply/suppliers/:storeId': 'manager-with-limit',
  'GET /api/pos/supply/suppliers/:storeId/:id': 'manager-with-limit',
  'PATCH /api/pos/supply/suppliers/:storeId/:id': 'manager-with-limit',
  'POST /api/pos/team/anomalies/:storeId/ack': 'manager-with-limit',
  'POST /api/pos/team/clock/:storeId': 'cashier',
  'POST /api/pos/team/corrections/:storeId': 'manager-with-limit',
  'POST /api/pos/team/roster/:storeId': 'manager-with-limit',
  'PATCH /api/pos/team/roster/:storeId/:id': 'manager-with-limit',
  'POST /api/pos/team/roster/:storeId/:id/cancel': 'manager-with-limit',
  // WEB back office (pos-web.controller.ts, pos-web-ops.controller.ts): a dashboard session, never a till. The store owner always passes; a staff member needs the route's pos.* key
  // and the store's plan must include POS. Who may do what in the till and the approval limits are changed by the OWNER only (staff are refused in code).
  'POST /api/pos-web/:storeId/sales/:saleId/resolve-review': 'manager-with-limit',
  'POST /api/pos-web/:storeId/sales/:saleId/refund': 'manager-with-limit',
  'POST /api/pos-web/:storeId/sales/:saleId/void': 'manager-with-limit',
  'POST /api/pos-web/:storeId/sessions/:sessionId/cash-adjustment': 'manager-with-limit',
  'POST /api/pos-web/:storeId/sessions/:sessionId/force-close': 'manager-with-limit',
  'POST /api/pos-web/:storeId/registers': 'manager-with-limit',
  'PATCH /api/pos-web/:storeId/registers/:registerId': 'manager-with-limit',
  'DELETE /api/pos-web/:storeId/registers/:registerId': 'manager-with-limit',
  'POST /api/pos-web/:storeId/devices/:deviceId/revoke': 'manager-with-limit',
  'POST /api/pos-web/:storeId/employees': 'manager-with-limit',
  'PATCH /api/pos-web/:storeId/employees/:employeeId': 'manager-with-limit',
  'DELETE /api/pos-web/:storeId/employees/:employeeId': 'manager-with-limit',
  'POST /api/pos-web/:storeId/employees/:employeeId/unlock-pin': 'manager-with-limit',
  'POST /api/pos-web/:storeId/employees/:employeeId/reset-pin': 'manager-with-limit',
  'POST /api/pos-web/:storeId/work-shifts': 'manager-with-limit',
  'PATCH /api/pos-web/:storeId/work-shifts/:shiftId': 'manager-with-limit',
  'DELETE /api/pos-web/:storeId/work-shifts/:shiftId': 'manager-with-limit',
  'GET /api/pos-web/:storeId/reports/daily': 'manager-with-limit',
  'GET /api/pos-web/:storeId/reports/range': 'manager-with-limit',
  'GET /api/pos-web/:storeId/reports/daily/export': 'manager-with-limit',
  'GET /api/pos-web/:storeId/reports/register/:registerId': 'manager-with-limit',
  'GET /api/pos-web/:storeId/reports/employee/:employeeId': 'manager-with-limit',
  'GET /api/pos-web/:storeId/audit-logs': 'manager-with-limit',
  'GET /api/pos-web/:storeId/settings': 'manager-with-limit',
  'PATCH /api/pos-web/:storeId/settings': 'manager-with-limit',
  'GET /api/pos-web/:storeId/cash/daybook': 'manager-with-limit',
  'POST /api/pos-web/:storeId/cash/expenses': 'manager-with-limit',
  'POST /api/pos-web/:storeId/cash/expenses/:id/decision': 'manager-with-limit',
  'POST /api/pos-web/:storeId/team/anomalies/ack': 'manager-with-limit',
  'POST /api/pos-web/:storeId/team/corrections': 'manager-with-limit',
  'POST /api/pos-web/:storeId/team/roster': 'manager-with-limit',
  'PATCH /api/pos-web/:storeId/team/roster/:id': 'manager-with-limit',
  'POST /api/pos-web/:storeId/team/roster/:id/cancel': 'manager-with-limit',
  'PATCH /api/pos-web/:storeId/customer-config/loyalty': 'manager-with-limit',
  'POST /api/pos-web/:storeId/customers': 'manager-with-limit',
  'PATCH /api/pos-web/:storeId/customers/:id': 'manager-with-limit',
  'POST /api/pos-web/:storeId/customers/:id/credit-adjust': 'manager-with-limit',
  'GET /api/pos-web/:storeId/catalog/modifiers': 'manager-with-limit',
  'POST /api/pos-web/:storeId/catalog/modifiers': 'manager-with-limit',
  'PATCH /api/pos-web/:storeId/catalog/modifiers/:id': 'manager-with-limit',
  'GET /api/pos-web/:storeId/catalog/price-books': 'manager-with-limit',
  'POST /api/pos-web/:storeId/catalog/price-books': 'manager-with-limit',
  'POST /api/pos-web/:storeId/catalog/price-books/customers/:customerId': 'manager-with-limit',
  'PATCH /api/pos-web/:storeId/catalog/price-books/:id': 'manager-with-limit',
  'GET /api/pos-web/:storeId/permissions': 'manager-with-limit',
  'PUT /api/pos-web/:storeId/permissions': 'owner',
  'POST /api/pos-web/:storeId/permissions/preset': 'owner',
  'POST /api/pos-web/:storeId/permissions/reset': 'owner',
  'GET /api/pos-web/:storeId/approval-limits': 'manager-with-limit',
  'PUT /api/pos-web/:storeId/approval-limits': 'owner',
};
