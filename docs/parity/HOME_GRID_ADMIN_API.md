# L6 — Smart home grid (backend hand-off for the web admin)

`GET api/pos/store/home-grid/:storeId` → `{tiles[], registers{registerId: tiles[]}, updatedAt}` (any till; capability `homeGrid`).
`PUT api/pos/store/home-grid/:storeId` body `{tiles[], registers{}}` — managers / owner (`catalog.edit`), replaces everything, audited (`home_grid_updated`). ≤ 60 tiles per list, ≤ 30 registers.
`GET api/pos/store/home-grid/:storeId/suggestions` → best sellers of the last 30 days not pinned yet: `{items:[{type:'product',refId,label,qty,sales}], basedOnDays:30}`. Suggestions are NEVER applied automatically.
Tile: `{id, type: product|category|action, refId, label?, color? (#rrggbb)}`. `refId` = productId / categoryId / action key (e.g. `hold`, `discount`). A register's own list, when non-empty, replaces the store list on that register.
