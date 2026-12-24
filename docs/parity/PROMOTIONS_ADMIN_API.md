# L5 — Automatic promotions on the till (backend hand-off for the web admin)

Existing admin routes (`api/discounts/:storeId…`, `AutomaticDiscount`) gain an optional `pos` object on create/update (null clears):

```json
{ "kind": "quantity_tier | bundle_price | time_window | standard",
  "tiers": [{"minQty": 3, "percent": 10}, {"minQty": 6, "percent": 15}],
  "bundleQty": 3, "bundlePrice": 1000,
  "days": [1,2,3,4,5], "fromTime": "17:00", "toTime": "21:00",
  "exclusive": false, "onlyPos": true }
```
- `quantity_tier`: highest tier whose `minQty` ≤ quantity of the targeted products wins (percent off those lines).
- `bundle_price`: every `bundleQty` targeted units cost `bundlePrice` together.
- `time_window`: the discount's own percentage/fixed value, only on `days` (0 = Sunday) between `fromTime`–`toTime` (store local time).
- `bogo` and `% off category` already exist (`discountType`, `target`).
- `exclusive`: cannot be combined with a coupon or another promotion. Default: coupon + automatic promotion stack.
- `onlyPos: true` hides it from the storefront checkout (needed for the new kinds; create them with `discountType: "percentage"`, `discountValue: 0`).

Till cache: `GET api/pos/sync/:storeId/promotions?updatedSince=` → `{items[], removedIds[], cursor}` (capability `promotions`). Paused/deleted ones come as `removedIds`.
The till applies them locally from the cache; the sold line carries the promotion name/amount, and the server's price-difference rules apply on sync.

## FIX-6 — promotions that take an item below cost

When a sale is created (live, offline replay or local-first sync) the server re-runs the store's automatic promotions. For every line whose **cost is known**
(`unitCostMinor`), if the promotion discount on that line leaves it under `cost × qty`, the sale gets:

- a `promotion_below_cost` flag (`detail: { totalBelowByMinor, lines: [{ variantId, sku, name, grossMinor, promoMinor, costMinor, belowByMinor }] }`) → the sale appears in **needs-review** (`GET /api/pos/sales/needs-review`);
- `sale.promotionBelowCost` (same shape without the flag wrapper) → the sale is also listed by `GET /api/pos/reports/price-differences/:storeId` (also with `alertOnly=true`);
- an activity-log entry `pos_promotion_below_cost` (category `security`) = the owner alert.

The sale is **never refused** because of this. Lines without a known cost, and lines without a promotion discount, are never listed. Pure logic: `promotionsBelowCost` in `pos-promotion-engine.util.ts`.
