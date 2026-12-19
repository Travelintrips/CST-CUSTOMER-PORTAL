-- CP-008: source-only. Requires separate preflight/approval before applying.
-- The existing migration already denies direct anon/authenticated grants.
-- Add default-deny RLS and remove any inherited PUBLIC grant.
begin;
alter table public.portal_password_reset_tokens enable row level security;
revoke all on table public.portal_password_reset_tokens from public, anon, authenticated;
revoke all on sequence public.portal_password_reset_tokens_id_seq from public, anon, authenticated;
-- Do not FORCE RLS or add a permissive policy: verify the portal backend role
-- and any existing policies/grants separately before enabling in DEV/PROD.
commit;
