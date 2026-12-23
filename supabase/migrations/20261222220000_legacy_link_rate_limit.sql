-- CP-049 source-only. Apply only through a separately approved release.
BEGIN;
ALTER TABLE portal_rate_limit.buckets DROP CONSTRAINT buckets_scope_check;
ALTER TABLE portal_rate_limit.buckets ADD CONSTRAINT buckets_scope_check CHECK (scope IN (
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
    'public-tracking:order',
    'legacy-customer-feedback:ip',
    'legacy-q:ip',
    'legacy-purchase-mini:ip',
    'legacy-customer-data:ip'
));
COMMIT;
