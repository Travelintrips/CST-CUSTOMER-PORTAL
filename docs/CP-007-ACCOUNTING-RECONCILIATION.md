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

## CP-011 compatibility follow-up

At the same pinned CST-SUPER-APP commit, `lib/db/src/schema/payments.ts` and `lib/db/src/schema/salesDocuments.ts` declare payments.amount, grand_total and amount_paid as NUMERIC(14,2); the payment_provider enum includes only paylabs. The portal now enforces the same exact range and distinguishes manual reservations by the persisted source/idempotency metadata, matching synthetic order ID, merchant reference and absence of a provider payment URL. A provider enum or a requested method alone does not prove that the payment is manual. Gateway-owned mutations must go through the authorized Finance/provider path rather than the standalone portal's manual status endpoint. Unchanged status replays remain no-ops. Ambiguous historical rows or overwritten provenance may now need authorized manual reconciliation; do not restore metadata by guessing.

`customerPortalFinanceConsumer.ts` is central-mode, non-production only and explicitly restricts event/payment/document company to company 1, with a company/project-specific tax and revenue configuration. Its call to postSalesInvoice is not passed the consumer's transaction client; settlement and processing-state updates use that client. An event or processing status alone is not proof of an atomic journal/settlement result. `routes/payments.ts` invokes the payment confirmation helper and legacy posting/recalculation after the paid transition. This is separate from the portal's manual AR transaction; do not invoke the upstream webhook or simulate-paid route to force a journal. Further work requires an agreed shared lock order and verified recovery/idempotency semantics across both repositories, including partial payment and posting failure. No finance consumer, new event producer, mode change or journal creation is enabled in this PR.


## CP-019: payment lifecycle and AR/GL acceptance boundary

The portal manual payment review now requires the exact proof identifier shown to
the reviewer; stale or foreign proof identifiers and multiple submitted proofs
are conflicts. The standalone purchase payment path shares the PO advisory lock
with gateway reservation and purchase webhook settlement. The same evidence hash
is serialized across POs. An unknown-expiry pending gateway reservation is not
silently replaced, and a new manual approval cannot clear an unresolved gateway
payment. This prevents a second local authorization; it does not prove that a
bank transfer or delayed external callback cannot result in an overpayment.
Such payments require reconciliation, not deletion or an invented refund.

The isolated billing lifecycle test covers manual DP and full payment, duplicate
review, stale proof, unresolved gateway charge, audit failure rollback and AR
reconciliation. A paid sales replay checks the recorded invoice against the
canonical paid/reserved rows and rejects historical drift without changing it.

GL acceptance remains a separate, blocking cross-repository integration task.
Re-read CST-SUPER-APP at b6fe0641886a634dc82bc43023985a9fbfb9b918:

- customerPortalPaymentFinance.ts blob 53503ece260782669802061ca19df57e9c580a18:
  payment-first lock and non-legacy event creation are incompatible with the
  portal invoice-first lock unless both writers agree on a shared protocol.
- customerPortalFinanceConsumer.ts blob 3337e7a5e0ab81f0516f1b875f5cbe0e8c9012c2:
  hard-coded company 1 and project-specific mapping, and invoice posting is not
  passed the settlement client's transaction. An audit/processing event is not
  proof of balanced journals.
- financeBoundary.ts blob b175529ae4f20862e4416813a8ab78eaa6b70483:
  production is deliberately legacy. No central consumer activation is authorized.

Acceptance requires isolated matching source payment, company, sales document,
AR balance, journal identity and balanced debit/credit entries, plus a test of
failure after invoice posting but before settlement, retry, reversal and two
installments. A PO receipt/proof is not a sales invoice journal identity. Do not
infer COA, posted status or finance company from a PO, create the event table in
the standalone portal, or backfill/settle active rows. GL integration is not
implemented by this draft; the finance owner must confirm the canonical schema
and transaction contract and authorize cross-repository source remediation.


## CP-019C draft: refund-aware portal reads

Canonical Finance Owner/GL and bank evidence belong to paired CST-SUPER-APP draft #21. The standalone portal does not create or mutate the refund ledger, invoke refunds, alter OTP, or activate workers. Where the canonical ledger exists, it computes net AR as paid receipts minus full posted refunds and exposes refund amount/status independently of the immutable original payment. A refunded payment cannot be replayed as a new payment; reservations are checked against net AR. Where the table is not installed, legacy behavior is unchanged. All changes remain draft; synthetic fixture does not prove active DB grants/RLS or UI acceptance.
