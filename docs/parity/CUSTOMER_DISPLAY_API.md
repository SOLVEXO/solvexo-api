# L4 — Customer display relay (capability `customerDisplay`)
Used only when the till and the display cannot see each other on the LAN. Store devices only (device token / owner login).
- `PUT api/pos/display/:storeId/:pairId` body `{state: "<json string>"}` (≤16 KB, `{v:1, seq, mode, lines, totals, paymentQr?…}`) → `{accepted}`; an older `seq` than the stored one is ignored (seq 1 = restarted till).
- `GET api/pos/display/:storeId/:pairId?since=<seq>&wait=<ms ≤20000>` → `{state: "<json>"|null}` — long-poll for a state newer than `since`.
- `pairId` = the 6-digit pairing code. One Redis slot per (store, pair), 6 h TTL; nothing is stored in Mongo. No admin UI needed.
