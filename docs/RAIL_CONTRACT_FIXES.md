# Rail backend — fixes for the Scout integration

Response to the Scout-side feedback (`docs/RAIL_CONTRACT.md`). Every item is now fixed in
`rail-media-backend` and covered by the test suite (42 checks passing). Nothing Scout
relies on changed shape; these are additive or stricter.

## 1. Seat changes after setup  ✅ fixed — new update endpoint
`PATCH /v1/tenants/:id` updates `seats` (and `status`, `onboarding_email`, and the
network counts). An expansion deal now reaches Rail — call PATCH with the new seat count.
Provision stays idempotent on `slug` (unchanged); updates go through PATCH.

```
PATCH /v1/tenants/<id>   Authorization: Bearer <token>
{ "seats": 25 }                     → 200 { id, slug, display_name, kind, seats, status }
```
`seats` is validated (1–100000) here too; bad values → 400 JSON.

## 2. Security  ✅ hardened
- **Token required in production.** With `NODE_ENV=production` (or `RAIL_ENV=production`)
  and no `RAIL_SERVICE_TOKEN`, the provisioning routes **fail closed → 503**. (In dev with
  no token they stay open, so the demo/seed/tests work.)
- **`Bearer ` prefix required.** A bare token with no `Bearer ` → 401. (Prefix matched
  case-insensitively, token matched exactly.)
- **Constant-time compare.** Token check now uses `crypto.timingSafeEqual` (length-checked
  first) — no timing leak.

## 3. roles_posted / hires  ✅ real path, no longer hardcoded 0
These are network-owned. The network service now **pushes them** via
`PATCH /v1/tenants/:id { "roles_posted": 4, "hires": 2 }`, and health returns the stored
values. Until they're pushed they read 0 and health lists them in a new
`network_pending` array, so Scout can tell "not synced yet" from "really zero".

## 4. Onboarding email — ownership defined  ✅ Rail owns the send
Rail is responsible for sending the welcome to `onboarding_email`; **Scout only supplies
the address.** On provision Rail queues it (`onboarding_status`: `queued`→`sent`) and the
provision response includes `onboarding: { email, status }`. The actual mailer is a
one-function stub (`sendOnboarding()`), ready to wire to your email service. A new
`onboarding_email` sent via PATCH re-queues it.

## 5. Small items  ✅ all fixed
- **Connection check:** `GET /v1/admin/ping` (authenticated) → `{ ok, authenticated, service, ts }`.
  Scout's "Test connection" can call this directly — no all-zero-UUID workaround needed.
- **JSON errors, not HTML:** unmatched routes → `404 {error:"not found"}`; invalid JSON
  body → `400 {error:"invalid JSON body"}`; server/DB errors → `500 {error:"internal error"}`.
  No more Express HTML error pages.
- **Seat validation:** `seats` must be an integer 1–100000 on both POST and PATCH; else
  `400 {error:"seats must be a whole number 1 to 100000"}`.

## Also addressed (your gaps list)
- **#11 CORS `Authorization`:** `Access-Control-Allow-Headers` now includes `Authorization`
  (and `Allow-Methods` includes `PATCH`), so a browser client could call these too.

## Response shapes (unchanged where Scout parses them)
Provision `201`/`200` and health `200` keep the fields Scout's allow-list reads; new fields
(`onboarding`, `network_pending`) are additive and safely dropped by Scout's parser. The
`already_existed: true` idempotent repeat is unchanged.

No rider-identity field is in any response — the boundary test still enforces it.
