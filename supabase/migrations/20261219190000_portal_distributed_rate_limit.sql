-- CP-006: source-only. Apply only with separate DEV/PROD approval.
-- Dedicated schema is not exposed via PostgREST; only the backend database
-- role should be granted USAGE and SELECT/INSERT/UPDATE if not the owner.
create schema portal_rate_limit;
revoke all on schema portal_rate_limit from public;

create table portal_rate_limit.buckets (
  scope text not null check (scope in (
    'signup:ip',
    'signup:email',
    'signup:phone',
    'google-id-token:ip',
    'password-login:ip',
    'password-login:email',
    'forgot-password:ip',
    'forgot-password:email',
    'reset-password:ip',
    'reset-password:email',
    'email-otp-request:ip',
    'email-otp-request:email',
    'email-otp-verify:ip',
    'email-otp-verify:email',
    'wa-otp-request:ip',
    'wa-otp-request:phone',
    'wa-otp-verify:ip',
    'wa-otp-verify:phone',
    'wa-trusted-login:ip',
    'public-quote:ip',
    'public-tracking:ip',
    'public-tracking:order'
  )),
  slot integer not null check (slot between 0 and 65535),
  attempts integer not null check (attempts between 1 and 1000),
  reset_at timestamptz not null,
  primary key (scope, slot)
);
revoke all on table portal_rate_limit.buckets from public;
alter table portal_rate_limit.buckets enable row level security;
-- No public policies. The migration owner can access rows; if the runtime
-- uses a distinct restricted role, review and grant a dedicated policy separately.
