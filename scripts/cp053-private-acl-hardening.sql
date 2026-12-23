-- DEV release-only supplement. Execute inside the same transaction as new
-- objects, before they become visible. Do not mutate global default ACLs.
DO $acl$
DECLARE
  obj record;
  grant_row record;
  principal text;
BEGIN
  FOR obj IN
    SELECT 'SCHEMA' AS kind, quote_ident(nspname) AS ident,
           nspowner AS owner_oid, nspacl AS acl
      FROM pg_namespace WHERE oid = 'portal_rate_limit'::regnamespace
    UNION ALL
    SELECT CASE WHEN c.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END,
           format('%I.%I', n.nspname, c.relname), c.relowner, c.relacl
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid IN ('portal_rate_limit.buckets'::regclass,
                     'public.portal_password_reset_tokens'::regclass,
                     'public.portal_password_reset_tokens_id_seq'::regclass)
  LOOP
    IF obj.owner_oid <> (SELECT oid FROM pg_roles WHERE rolname = current_user) THEN
      RAISE EXCEPTION 'CP053 unexpected object owner: %', obj.ident;
    END IF;
    EXECUTE format('REVOKE ALL PRIVILEGES ON %s %s FROM PUBLIC CASCADE',
                   obj.kind, obj.ident);
    FOR grant_row IN SELECT DISTINCT grantee FROM aclexplode(obj.acl)
                     WHERE grantee <> obj.owner_oid AND grantee <> 0
    LOOP
      SELECT quote_ident(rolname) INTO STRICT principal FROM pg_roles
       WHERE oid = grant_row.grantee;
      EXECUTE format('REVOKE ALL PRIVILEGES ON %s %s FROM %s CASCADE',
                     obj.kind, obj.ident, principal);
    END LOOP;
  END LOOP;
  IF (SELECT count(*) FROM pg_class
       WHERE oid IN ('portal_rate_limit.buckets'::regclass,
                     'public.portal_password_reset_tokens'::regclass)
         AND relrowsecurity) <> 2
     OR EXISTS (SELECT 1 FROM pg_policy
                 WHERE polrelid IN ('portal_rate_limit.buckets'::regclass,
                                    'public.portal_password_reset_tokens'::regclass))
  THEN RAISE EXCEPTION 'CP053 expected default-deny RLS'; END IF;
END
$acl$;
