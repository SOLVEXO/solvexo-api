# L11 — Insights (backend hand-off for the web admin)

Capability `insights`; permission `reports.view` (managers + owner).
- `GET api/pos/insights/:storeId?days=30` (7–90) → `{days, bestSellers[], reorder[], slowMovers[], deadStock[], marginAlerts[], costsHidden}`.
  - `reorder[]`: `{variantId, productId, sku, name, stock, reorderPoint, perDay, daysOfCover, suggestedQty, unitCostMinor, estimatedCostMinor}` — variants at/below their reorder point or with < 7 days of cover; `suggestedQty` covers 7 days lead time + 14 days. Turn into a draft purchase order with the existing supply route (`POST api/pos/supply/...` create PO as draft) — one supplier per PO.
  - `slowMovers[]`: > 90 days of cover at the current rate. `deadStock[]`: in stock, no sales in the window, variant older than the window.
  - `marginAlerts[]`: margin < 10% or below cost (`belowCost`). Withheld (`[]`, `costsHidden:true`) for non-owners when the owner hides costs; cost keys (`marginPercent`, `unitCostMinor`, `estimatedCostMinor`, `stockCostMinor`) are also stripped by the cost-visibility interceptor.
- `GET api/pos/insights/:storeId/summary` → `{storeName, salesCount, netMinor, yesterdayNetMinor, top, lowStock, text}` — `text` is the ready-to-send end-of-day message.
Not built yet: the scheduled end-of-day send (WhatsApp needs a Meta-approved template; e-mail can use the existing channel) — see TO ADD LATER.

## End-of-day e-mail (owner opt-in) — capability `insightsEmail`
- `GET api/pos/insights/:storeId/email` → `{enabled, to, hour, canEdit}` · `PUT` body `{enabled, to, hour (0–23 store-local, default 21)}`; owner only (`settings.store.edit`), audited (`insights_email_updated`). A valid `to` is required to switch it on.
- Hourly cron (`POS_INSIGHTS_EMAIL_CRON`, job lease `pos:insights-email`) sends `summary.text` once per store-local day at the chosen hour; claim-then-send, a failed send releases the claim.
- WhatsApp: still needs a Meta-approved template — not sent.
