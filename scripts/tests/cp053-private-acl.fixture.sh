#!/usr/bin/env bash
# Dedicated PostgreSQL only, no published port or external network.
set -euo pipefail
cd "$(dirname "$0")/../.."
image="\${CP053_PG_IMAGE:-postgres:17-alpine}"
[[ "$image" == postgres:17-alpine || "$image" == postgres:17.6 ]] || exit 2
name=cp053-acl-fixture-$(date +%s)-$$
docker run --pull=never -d --network none --name "$name" --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD=cp053-fixture-only -e POSTGRES_DB=cp053_fixture "$image" >/dev/null
trap 'docker rm -f -v "$name" >/dev/null 2>&1 || true' EXIT
for i in $(seq 1 40); do docker exec "$name" pg_isready -U postgres -d cp053_fixture >/dev/null 2>&1 && break; sleep 1; done
p() { docker exec -i "$name" psql -X -v ON_ERROR_STOP=1 -U postgres -d cp053_fixture "$@"; }
p <<'SQL'
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE ai_task_hostinger NOLOGIN BYPASSRLS;
CREATE ROLE aicore_dev_runtime NOLOGIN;
CREATE ROLE cp_owner NOLOGIN;
ALTER DATABASE cp053_fixture OWNER TO cp_owner;
GRANT CREATE ON SCHEMA public TO cp_owner;
SET ROLE cp_owner;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role, ai_task_hostinger, aicore_dev_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO service_role, ai_task_hostinger, aicore_dev_runtime;
ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES GRANT USAGE ON SCHEMAS TO service_role;
CREATE TABLE public.portal_customers(id integer PRIMARY KEY);
INSERT INTO public.portal_customers VALUES(1);
CREATE TABLE public.unrelated_fixture(id integer);
RESET ROLE;
SQL
# A failure anywhere inside the bundle must roll back every newly created object.
if { echo 'SET ROLE cp_owner;'; scripts/cp053-dev-migration-bundle.sh --emit-sql | sed '$s/^COMMIT;$/SELECT 1\/0; COMMIT;/'; } | p >/dev/null 2>&1; then
  echo 'Expected forced migration rollback did not occur' >&2; exit 1
fi
p <<'SQL'
DO $$ BEGIN
 IF to_regnamespace('portal_rate_limit') IS NOT NULL
    OR to_regclass('public.portal_password_reset_tokens') IS NOT NULL
    OR to_regclass('public.portal_password_reset_tokens_id_seq') IS NOT NULL
 THEN RAISE EXCEPTION 'atomic migration rollback failed'; END IF;
END $$;
SQL
{ echo 'SET ROLE cp_owner;'; scripts/cp053-dev-migration-bundle.sh --emit-sql; } | p
p <<'SQL'
DO $$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role','ai_task_hostinger','aicore_dev_runtime'] LOOP
   IF has_schema_privilege(r,'portal_rate_limit','USAGE,CREATE')
      OR has_table_privilege(r,'portal_rate_limit.buckets','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_table_privilege(r,'public.portal_password_reset_tokens','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_sequence_privilege(r,'public.portal_password_reset_tokens_id_seq','USAGE,SELECT,UPDATE')
   THEN RAISE EXCEPTION 'unexpected effective privilege for %',r; END IF;
 END LOOP;
 IF NOT has_table_privilege('service_role','public.unrelated_fixture','SELECT') OR NOT has_table_privilege('ai_task_hostinger','public.unrelated_fixture','INSERT') THEN
   RAISE EXCEPTION 'unrelated privileges changed';
 END IF;
END $$;
SET ROLE cp_owner;
INSERT INTO portal_rate_limit.buckets VALUES ('legacy-customer-data:ip',0,1,now());
INSERT INTO public.portal_password_reset_tokens(customer_id,email,token_hash,expires_at) VALUES(1,'fixture@example.invalid','fake-hash',now());
CREATE TABLE public.default_acl_probe(id integer);
RESET ROLE;
DO $$ BEGIN
 IF NOT has_table_privilege('service_role','public.default_acl_probe','SELECT') THEN RAISE EXCEPTION 'global default ACL changed'; END IF;
END $$;
SET ROLE service_role;
DO $$ BEGIN
 BEGIN PERFORM 1 FROM public.portal_password_reset_tokens; RAISE EXCEPTION 'bypass role read allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
SELECT 'CP053_DEFAULT_ACL_BYPASS_RLS_ATOMIC_ROLLBACK_PASS' AS result;
SQL
