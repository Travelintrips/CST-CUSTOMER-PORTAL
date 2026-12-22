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
