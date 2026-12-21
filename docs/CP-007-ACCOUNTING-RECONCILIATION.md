# CP-007: Sales invoice accounting boundary (draft)

Scope: Customer Portal source-only remediation. Do not run this playbook against
an active database or deploy the patch without separate approval.

## Implemented protections

- Authorize and lock the invoice before handling a customer payment replay.
- Verify the original amount (when supplied) and payment method on replay.
- Use exact fixed-point cents for amounts and reject non-positive reservations.
- Use invoice-first locking in both portal customer and administrator payment
  paths. Verify paid and pending payment totals against the recorded invoice.
- Stop on discrepancies rather than silently overwrite historical balances.
- Only confirmed paid transitions change invoice amounts; failed, expired and
  cancelled reservations do not rewrite receivables.
- Preserve the existing activity and notification transaction.

## Unverified integration / release hold

The portal repository's billing implementation uses sales_documents and payments.
This patch does not establish a general-ledger posting contract, chart of accounts,
journal source keys, currency rules, external ERP ownership, reversal workflow
or cross-system settlement semantics. Do not invent ledger entries, retrofit old
payments or rely on a status flag as proof of journal posting.

Before release, the accounting owner must verify the canonical AR and GL schema,
invoice/payment source of truth, debit/credit mapping, posting and reversal rules,
uniqueness/idempotency constraints, transaction boundary, and lock order across
every external writer. Confirm the portal role's permissions without changing
active data. Validate the exact numeric scale and established enum values.

In a disposable isolated database, exercise simultaneous reservations and
confirmations, duplicate replays, rollback after journal/audit failure (once the
GL contract is known), manual/provider transition conflicts, historical balance
drift and terminal payment states. Reconcile the legacy balances from authoritative
evidence before enabling this stricter fail-closed control. Historical anomalies
may block new portal payments with HTTP 409 until reconciled.

No active database query, payment, journal post, worker or deployment is authorized
by this document.

## CP-011 cross-repository contract discovery (source-only)

Review of CST-SUPER-APP at commit `b6fe0641886a634dc82bc43023985a9fbfb9b918` identified the following source contracts:

- `artifacts/api-server/src/lib/customerPortalPaymentContract.ts`: correlation identity is `customer_portal:payment:<id>:payment_confirmed`.
- `artifacts/api-server/src/lib/customerPortalPaymentFinance.ts`: canonical paid transition and `customer_payment_finance_events` event are written in one transaction in non-legacy mode. It locks the payment row first; the portal currently locks the invoice first. Coordinating lock order and transition semantics is mandatory before combining the paths.
- `artifacts/api-server/src/lib/customerPortalPaymentBoundaryMigration.ts`: the finance event table is development-only, uses unique source-project/payment/event and correlation identity, and requires company ownership. Do not apply or assume this table exists in production.
- `artifacts/api-server/src/lib/financeBoundary.ts`: production forces customer portal legacy finance; central/shadow modes are explicitly non-production. An event is not itself evidence that a journal was posted.
- `artifacts/api-server/src/lib/portalPaymentCompanyMigration.ts`: legacy company backfill derives payment ownership from the referenced sales document; ambiguous records are not eligible for automatic backfill. This is evidence for the ownership contract, not authorization to run the migration.

CST-BIZPORTAL source at `647f27786dedcadc6392a37ff2c03b7c81e843bc` reads `public.sales_documents` and accounting tables. The separate cst-akunting generated type schema includes UUID journal tables and is not proven to be the same finance backend. Do not copy those journal definitions into the portal.

Portal remediation: copy the authorized invoice company into every new sales payment; require matching payment/invoice company on replay and admin transitions; reject inconsistent paid/pending amounts or ownership during reconciliation; constrain payment detail/list reads to matching company ownership. Existing mismatches (including NULL payment company for a non-NULL invoice company) may require authorized reconciliation. Legacy unassigned invoice/payment pairs remain AR-only; no company is inferred for them.

CP-011 GL status: contract identified, integration NOT verified. No GL writes, finance event creation, mode changes, migration, backfill, worker, or active DB access in this PR. Before GL acceptance, verify shared database/roles and source-of-truth against the owner, reconcile lock order and payment transition/provider contract, and exercise event-to-journal posting, idempotency and reversal in an isolated environment with synthetic rows. Production release remains HOLD.
