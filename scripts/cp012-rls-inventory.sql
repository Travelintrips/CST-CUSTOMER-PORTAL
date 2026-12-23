-- CP-012: read-only inventory; run ONLY in an explicitly approved environment.
-- Does not select application data, credentials, tokens, or connection strings.
-- Does not change policies, role memberships, grants or tables.
begin transaction read only;

with targets(schema_name, relation_name) as (values
  ('public','portal_customers'), ('public','portal_company_members'),
  ('public','portal_auth_identities'), ('public','portal_email_otp_codes'),
  ('public','wa_otp_codes'), ('public','trusted_devices'),
  ('public','portal_password_reset_tokens'), ('public','customer_service_requests'),
  ('public','customer_service_request_items'), ('public','customer_service_request_documents'),
  ('public','portal_product_orders'), ('public','logistic_orders'),
  ('public','sales_documents'), ('public','sales_document_lines'), ('public','payments'),
  ('public','trucking_booking_requests'), ('public','trucking_booking_stops'),
  ('public','trucking_payments'), ('public','trucking_status_events'),
  ('public','mkt_notification_queue'), ('public','mkt_po_payment_proofs'),
  ('public','mkt_gateway_payments'), ('public','paylabs_configurations'),
  ('public','paylabs_payment_methods'), ('portal_rate_limit','buckets')
)
select t.schema_name, t.relation_name, c.oid is not null as relation_exists,
       c.relkind, pg_get_userbyid(c.relowner) as relation_owner,
       c.relrowsecurity as rls_enabled, c.relforcerowsecurity as rls_forced,
       c.relacl as explicit_acl,
       case when c.oid is not null then has_table_privilege(current_user,c.oid,'SELECT') end as runtime_select,
       case when c.oid is not null then has_table_privilege(current_user,c.oid,'INSERT') end as runtime_insert,
       case when c.oid is not null then has_table_privilege(current_user,c.oid,'UPDATE') end as runtime_update,
       case when c.oid is not null then has_table_privilege(current_user,c.oid,'DELETE') end as runtime_delete
  from targets t
  left join pg_namespace n on n.nspname=t.schema_name
  left join pg_class c on c.relnamespace=n.oid and c.relname=t.relation_name
 order by t.schema_name,t.relation_name;

select current_user as effective_role, session_user as login_role,
       r.rolsuper as superuser, r.rolbypassrls as bypass_rls,
       r.rolinherit as inherits_roles, r.rolcreaterole as creates_roles
  from pg_roles r where r.rolname=current_user;

-- Record all direct role grants for inspection (role names only, no passwords).
select granted.rolname as granted_role, member.rolname as member_role,
       m.admin_option
  from pg_auth_members m
  join pg_roles granted on granted.oid=m.roleid
  join pg_roles member on member.oid=m.member
 where pg_has_role(current_user,member.oid,'MEMBER') or member.rolname=current_user
 order by member.rolname,granted.rolname;

-- Enumerate policies rather than assuming that RLS enabled means deny-by-default.
select schemaname,tablename,policyname,permissive,roles,cmd,qual,with_check
  from pg_policies
 where schemaname in ('public','portal_rate_limit')
 order by schemaname,tablename,policyname;

-- Ownership/identity columns help compare the actual schema against source.
select table_schema,table_name,column_name,data_type,is_nullable
  from information_schema.columns
 where table_schema in ('public','portal_rate_limit')
   and column_name in ('id','company_id','portal_customer_id','customer_id','customer_email','email','request_id','ref_id','ref_kind')
 order by table_schema,table_name,ordinal_position;

rollback;
