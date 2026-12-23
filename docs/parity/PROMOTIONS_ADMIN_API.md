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
