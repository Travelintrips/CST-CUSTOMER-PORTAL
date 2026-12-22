# CP-049: remaining standalone interface boundary

Source audit 2026-12-22: Portal baseline 5c76eca847c135b03a9f5bdf78ec98c5464371b2; SUPER-APP draft source 1e00e3c1f6ca7a3632d088655fcdffc78c64a0e1.

The Portal renders the following legacy forms, but its standalone server has no dispatch for these exact namespaces. Its unmatched API fallback is CUSTOMER_PORTAL_LOCAL_ENDPOINT_NOT_FOUND (404 once ready). The SUPER-APP mounts these routes under its own API router:

| Portal UI | API namespace | SUPER-APP ownership source | Status |
| --- | --- | --- | --- |
| Purchase request, goods receipt, vendor invoice | /api/purchase-mini/:token | purchaseMiniFormRoute.ts, index.ts | BLOCKED: standalone API ownership/integration |
| Customer feedback | /api/customer-feedback/:token | customerFeedback.ts, index.ts | BLOCKED: standalone API ownership/integration |
| Customer data form | /api/customer-data/:token | customerDataForm.ts, index.ts | BLOCKED: standalone API ownership/integration |
| Short link | /api/q/:code | routes/index.ts | BLOCKED: standalone API ownership/integration |

This is source-based ownership evidence, not a hosted DEV HTTP probe. The legacy purchase mini POST can auto-post vendor invoice accounting; customer data POST can send WhatsApp. Do not blindly proxy or invoke these routes on active environments. No active credentials, DB, OTP or worker are needed for the new UI tests. They use synthetic API responses and prove UI behavior only, not legacy backend writes. Existing canonical Portal endpoints and CP-050 accounting evidence remain independent.

Closure requires a deliberate bounded integration contract: confirm canonical service and tenancy, token lifecycle/expiry/one-time atomicity, replay/idempotency, financial side effects, and notification effects; test isolated route and transaction semantics with deny-by-default external transport before any deployment decision. Do not mislabel absent local endpoints as PASS or add a generic proxy.

## Follow-up: local feedback and short-link closure

Implemented exact standalone dispatch for feedback GET/POST and short-link GET. PostgreSQL locks the capability row and commits a single feedback submission or atomic hit-count increment. The public handler never accepts order/company IDs from a request, creates tables, dispatches messages, or calls an external service. Feedback tokens must be canonical 64-character lowercase hexadecimal (SUPER uses 32 random bytes); legacy noncanonical tokens fail closed. Short codes require 8–32 uppercase alphanumeric characters (canonical generator uses 8). Short targets are deliberately restricted to explicit Portal routes, no query/fragment, no external host, no absolute URL unless its HTTPS origin exactly matches configured CUSTOMER_PORTAL_PUBLIC_URL. This trades compatibility for fail-closed behavior; old links outside this contract require review, not an automatic redirect. Expiry does not automatically send WhatsApp.

The new rate-limit migration only expands the existing constraint; preserves the existing scopes and RLS. It is source-only; active database has not been checked or migrated. Runtime needs the canonical tables and approved rate-limit schema/secret. Missing prerequisites fail closed. The test uses a disposable PostgreSQL 17 container, network none, the actual standalone HTTP runtime with no operational environment variables, and explicit worker OFF. It proves concurrent duplicate rejection, cross-token isolation, invalid payload rejection, expired/revoked rejection, rollback, redirect allowlist, atomic hit counts, bounded rate limit and retained RLS, HTTP dispatch, no-store, referrer policy and cross-origin denial. No real transaction or notification was triggered. Hosted acceptance and real schema compatibility remain unverified.

Status: feedback and short link isolated PASS. Purchase mini and customer-data remain BLOCKED pending canonical financial submission/notification contracts and isolated end-to-end tests. No change to previously verified billing handlers or SUPER-APP source.
