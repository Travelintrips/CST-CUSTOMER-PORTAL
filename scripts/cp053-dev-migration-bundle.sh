#!/usr/bin/env bash
# Emit only reviewed SQL; never connects to any database. Release execution
# requires a verified DEV target, fresh encrypted backup and Owner approval.
set -euo pipefail
[[ $# -eq 1 && "$1" == --emit-sql ]] || { echo "Usage: $0 --emit-sql" >&2; exit 2; }
cd "$(dirname "$0")/.."
cat <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DO $$ BEGIN
  IF to_regnamespace('portal_rate_limit') IS NOT NULL
     OR to_regclass('public.portal_password_reset_tokens') IS NOT NULL
     OR to_regclass('public.portal_password_reset_tokens_id_seq') IS NOT NULL
  THEN RAISE EXCEPTION 'CP053 existing objects; stop for manual reconciliation'; END IF;
END $$;
SQL
# The two historical files contain their own outer transaction delimiters.
# Remove only the known standalone delimiters, retaining every DDL statement.
for migration in \
  20260926213000_portal_password_reset_tokens.sql \
  20261219190000_portal_distributed_rate_limit.sql \
  20261219203000_portal_password_reset_rls.sql \
  20261222220000_legacy_link_rate_limit.sql; do
  sed -E '/^[[:space:]]*(BEGIN|COMMIT);[[:space:]]*$/Id' "supabase/migrations/$migration"
done
cat scripts/cp053-private-acl-hardening.sql
printf '\nCOMMIT;\n'
