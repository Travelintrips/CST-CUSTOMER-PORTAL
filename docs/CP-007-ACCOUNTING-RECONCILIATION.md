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
