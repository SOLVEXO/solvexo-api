# L12 — Device fleet + What's new (backend hand-off for the web admin)

Capability `fleet`.
**Till → server:** `POST api/pos/fleet/heartbeat` (device token) `{appVersion, appBuild, osVersion, queueSize, employeeName?, lat?, lng?}` → `{forceLogout, serverTime}`. Location is optional and rounded to 2 decimals (~1 km). `forceLogout:true` is returned once after an owner asked for a remote sign-out.
**Owner dashboard (seller JWT):**
- `GET api/pos/fleet/store/:storeId` → `{newestVersion, devices[{id,name,registerId,platform,status,appVersion,appBuild,osVersion,lastSeenAt,online(<10 min),queueSize,lastEmployeeName,location?,outdated,logoutPending}], summary{total,online,outdated,queued}}`.
- `POST api/pos/fleet/store/:storeId/:deviceId/logout` — remote sign-out (audited `device_remote_logout`).
- Revoking a device: existing `POST api/pos/devices/:storeId/:deviceId/revoke` (immediate; the till's next request is refused).
**What's new (platform admin, permission `content.manage`):** `GET/POST api/pos/fleet/admin/release-notes`, `PUT/DELETE …/:id` with `{version:"1.0.5", title, items:[…], active}`. Tills read `GET api/pos/fleet/whats-new?since=<installed version>` (notes newer than that, newest first).
