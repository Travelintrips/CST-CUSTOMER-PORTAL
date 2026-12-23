import { createHmac } from "node:crypto";
import { isIP } from "node:net";

// One bounded slot space per policy; a collision can only share a limit, never
// reset an active bucket. All instances must use the same dedicated secret.
const POLICIES = new Map([
  ["legacy-customer-feedback:ip", { max: 60, windowMs: 900000 }],
  ["legacy-purchase-mini:ip", { max: 60, windowMs: 900000 }],
  ["legacy-customer-data:ip", { max: 60, windowMs: 900000 }],
  ["legacy-q:ip", { max: 60, windowMs: 900000 }],
  [
    "signup:ip",
    {
      "max": 10,
      "windowMs": 3600000
    }
  ],
  [
    "signup:email",
    {
      "max": 3,
      "windowMs": 3600000
    }
  ],
  [
    "signup:phone",
    {
      "max": 3,
      "windowMs": 3600000
    }
  ],
  [
    "google-id-token:ip",
    {
      "max": 20,
      "windowMs": 900000
    }
  ],
  [
    "password-login:ip",
    {
      "max": 10,
      "windowMs": 900000
    }
  ],
  [
    "password-login:email",
    {
      "max": 10,
      "windowMs": 900000
    }
  ],
  [
    "forgot-password:ip",
    {
      "max": 5,
      "windowMs": 900000
    }
  ],
  [
    "forgot-password:email",
    {
      "max": 3,
      "windowMs": 3600000
    }
  ],
  [
    "reset-password:ip",
    {
      "max": 10,
      "windowMs": 900000
    }
  ],
  [
    "reset-password:email",
    {
      "max": 10,
      "windowMs": 900000
    }
  ],
  [
    "email-otp-request:ip",
    {
      "max": 5,
      "windowMs": 900000
    }
  ],
  [
    "email-otp-request:email",
    {
      "max": 3,
      "windowMs": 600000
    }
  ],
  [
    "email-otp-verify:ip",
    {
      "max": 10,
      "windowMs": 900000
    }
  ],
  [
    "email-otp-verify:email",
    {
      "max": 10,
      "windowMs": 900000
    }
  ],
  [
    "wa-otp-request:ip",
    {
      "max": 10,
      "windowMs": 900000
    }
  ],
  [
    "wa-otp-request:phone",
    {
      "max": 3,
      "windowMs": 600000
    }
  ],
  [
    "wa-otp-verify:ip",
    {
      "max": 10,
      "windowMs": 900000
    }
  ],
  [
    "wa-otp-verify:phone",
    {
      "max": 10,
      "windowMs": 54000000
    }
  ],
  [
    "wa-trusted-login:ip",
    {
      "max": 20,
      "windowMs": 900000
    }
  ],
  [
    "public-quote:ip",
    {
      "max": 20,
      "windowMs": 900000
    }
  ],
  [
    "public-tracking:ip",
    {
      "max": 1000,
      "windowMs": 900000
    }
  ],
  [
    "public-tracking:order",
    {
      "max": 15,
      "windowMs": 900000
    }
  ]
]);
export const RATE_LIMIT_SLOTS = 65536;

export const CONSUME_RATE_LIMIT_SQL = `
  insert into portal_rate_limit.buckets as bucket (scope, slot, attempts, reset_at)
  values ($1, $2, 1, statement_timestamp() + $4::bigint * interval '1 millisecond')
  on conflict (scope, slot) do update set
    attempts = case when bucket.reset_at <= statement_timestamp() then 1 else bucket.attempts + 1 end,
    reset_at = case when bucket.reset_at <= statement_timestamp()
      then statement_timestamp() + $4::bigint * interval '1 millisecond' else bucket.reset_at end
  where bucket.reset_at <= statement_timestamp() or bucket.attempts < $3::integer
  returning attempts
`;

function unavailable() {
  return Object.assign(new Error("Pembatas permintaan tidak tersedia. Coba lagi nanti."), {
    statusCode: 503, code: "RATE_LIMIT_UNAVAILABLE",
  });
}

export function normalizeRateLimitIp(value) {
  const ip = typeof value === "string" ? value.trim() : "";
  const kind = isIP(ip);
  if (kind === 4) return ip;
  if (kind !== 6 || ip.includes("%")) return null;
  const normalized = new URL("http://[" + ip + "]/").hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(normalized);
  if (!mapped) return normalized;
  const hi = Number.parseInt(mapped[1], 16), lo = Number.parseInt(mapped[2], 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

export function trustedRateLimitPeer(request, configured = process.env.PORTAL_TRUSTED_PROXY_IPS || "") {
  const peer = normalizeRateLimitIp(request.socket?.remoteAddress) ?? "unknown";
  const trusted = new Set(String(configured).split(",").map(normalizeRateLimitIp).filter(Boolean));
  if (!trusted.has(peer)) return peer;
  const header = request.headers?.["x-forwarded-for"];
  if (typeof header !== "string" || header.length > 2048) return peer;
  const chain = header.split(",").map(normalizeRateLimitIp);
  if (!chain.length || chain.length > 16 || chain.some(ip => !ip)) return peer;
  // Walk from the trusted socket toward the original caller. Never trust a
  // caller-controlled prefix beyond the first untrusted address.
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!trusted.has(chain[i])) return chain[i];
  }
  return peer;
}

export function createDistributedRateLimiter({ query, secret = process.env.PORTAL_RATE_LIMIT_HMAC_KEY } = {}) {
  return async (key, max, windowMs) => {
    if (typeof secret !== "string" || Buffer.byteLength(secret) < 32 || typeof query !== "function" ||
        typeof key !== "string" || key.length > 1024) throw unavailable();
    const match = /^([^:]+:[^:]+):(.+)$/.exec(key);
    const policy = match && POLICIES.get(match[1]);
    if (!policy || policy.max !== max || policy.windowMs !== windowMs) throw unavailable();
    const scope = match[1], subject = match[2];
    const slot = createHmac("sha256", secret).update(scope + "\\0" + subject).digest().readUInt16BE(0);
    try {
      const result = await query(CONSUME_RATE_LIMIT_SQL, [scope, slot, max, windowMs]);
      if (result?.rowCount === 0) return false;
      if (result?.rowCount === 1 && Number.isInteger(result.rows?.[0]?.attempts) &&
          result.rows[0].attempts >= 1 && result.rows[0].attempts <= max) return true;
      throw unavailable();
    } catch {
      // No process-local fallback, no reset or retry on an ambiguous write.
      throw unavailable();
    }
  };
}
