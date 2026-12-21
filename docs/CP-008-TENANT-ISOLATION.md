# CP-008 tenant isolation

This patch is source-only. Never apply migrations or run integration fixtures against DEV or PROD as part of this PR. Production release remains HOLD.

## API boundary
Company-owned rows require both the caller's resolved company list and an active membership checked by PostgreSQL in the same statement. Matching a former owner or contact email cannot override an assigned company. Individual records with no company use the primary owner, then the legacy owner only when the primary is absent, and finally a nonblank, case-insensitive email only when both owners are absent (CRM rows without owner columns use email only when unassigned). Invoice, payment, RFQ, purchase order, trucking, marketplace and document queries reuse this predicate where applicable.

Formerly visible records may disappear if their company membership is inactive or ownership data conflicts. Reconcile those records through authorized review, not by relaxing the predicate. The statement-level membership check does not establish atomic authorization for unrelated multi-statement operations.

## Database boundary
The backend uses direct PostgreSQL credentials and the portal's own session identity. Do not assume Supabase auth.uid() maps to portal customer IDs, or that the backend role is subject to RLS. The included migration only enables RLS and removes public/client grants on the portal-owned password-reset-token table and its sequence. It does not FORCE RLS or change shared legacy tables. The backend role and password-reset flow must be verified in an approved environment before applying the migration.

Before implementing shared-table RLS:
- Inventory actual table schemas, ownership identifiers, existing policies, table grants, role memberships, role BYPASSRLS and table ownership. Confirm every portal and non-portal consumer, including payment and accounting services.
- Establish a verified transaction-scoped tenant identity contract, with connection-pool cleanup and least privilege; never trust arbitrary client-set identity.
- Design SELECT/INSERT/UPDATE/DELETE policies with appropriate USING and WITH CHECK predicates, including membership revocation, legacy ownership, and service/admin roles.
- Exercise denied and allowed cross-company access against a disposable schema, concurrent membership revocation and pooled connection reuse, and verify rollback and unrelated service compatibility. Obtain explicit approval for any active database inspection or migration.
- GL journal integration remains pending independent verification; no canonical GL schema is assumed here.

The CI fixture uses a dedicated loopback PostgreSQL service, synthetic records and no active DSN. Passing it does not establish production-wide database RLS or active database integration.

## CP-012 — isolated RLS boundary proof
- `scripts/cp012-rls-inventory.sql` inventories catalog metadata only, in a read-only transaction ending in rollback. It is executed automatically on the disposable CI database; execution against any active database requires separate approval. Catalog output may contain internal role/policy names and must remain restricted.
- `scripts/tests/rls-boundary.postgres-test.mjs` uses three separate authenticated PostgreSQL logins with no superuser or BYPASSRLS rights, an owner-protected identity/membership map, FORCE RLS and USING/WITH CHECK. It exercises visibility, unauthorized CRUD, reassignment, spoofed context, an unmapped login, membership revocation between statements and rollback.
- This separate-login model is a synthetic proof of policy behavior, not an implementation of the application's current shared-login identity contract. It does not prove concurrent revocation, pooled identity switching, compatibility with other services, or active-table RLS. Do not apply its fixture DDL outside CI.
- Next gate: authorized catalog inventory, owner/consumer contract review and design of a verified runtime identity boundary before any shared-table policy migration. Accounting GL remains separately gated.
