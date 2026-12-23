# L5 — Gift cards at the till (backend hand-off for the web admin)

Routes (all `api/pos/gift-cards/:storeId/…`, POS device + PIN session, writes idempotent via `Idempotency-Key`; capability `giftCards`):

| Route | Body | Notes |
|---|---|---|
| `GET balance?code=` | – | status/balance/expiry; 404 `GIFT_CARD_NOT_FOUND` |
| `POST sell` | `{amount, ref?}` | new card, generated code; `ref` makes a retry return the same card |
| `POST activate` | `{amount, code, ref?}` | activates a pre-printed card code; 409 `GIFT_CARD_CODE_EXISTS` |
| `POST topup` | `{code, amount, ref?}` | adds value (ledger type `adjustment`, "Top-up at till") |
| `POST redeem` | `{code, amount, saleRef}` | tender; conditional `$inc`, never negative; 409 `GIFT_CARD_INSUFFICIENT` / `GIFT_CARD_INACTIVE`; replay by `saleRef` returns `replayed:true` |
| `POST reverse` | `{saleRef}` | gives a redeemed amount back once (void/failed sale) |

Same `GiftCard` / `GiftCardTransaction` collections as the storefront: a till-sold card is spendable online and vice-versa. Ledger rows carry `pos:<kind>:<ref>` in `checkoutId`.
The tender is online-only (balance lives on the server); the till fast-fails (1.5 s) when offline.
Admin screens already exist for issue/adjust/disable/list/transactions (`api/gift-cards/:storeId…`); the ledger descriptions "Sold at till", "Activated at till", "Top-up at till", "Paid at till", "Till payment reversed" are new.
