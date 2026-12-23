import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import nodemailer from "nodemailer";
import { pool, query } from "./db.mjs";
import { createDistributedRateLimiter, trustedRateLimitPeer } from "./distributed-rate-limit.mjs";
import { createSession, sessionCookies } from "./session.mjs";
import { isPortalLoginMethodAllowed } from "./dev-admin-email-otp-policy.mjs";
import { readDevHostingerSmtpPassword } from "./dev-hostinger-smtp-credential.mjs";
import { isIsolatedTestAuthEnabled } from "./portal-security-contract.mjs";
import { customerPortalFonnteConfigured, resolveCustomerPortalFonnteToken } from "./fonnte-config.mjs";

const APP_ENV = process.env.APP_ENV ?? process.env.NODE_ENV ?? "development";
const IS_PRODUCTION =
  APP_ENV === "production" ||
  process.env.NODE_ENV === "production" ||
  process.env.REPLIT_DEPLOYMENT === "1";
// The public DEV portal uses the existing Google/session auth, never test-only
// OTP disclosure or synthetic login. The flag is scoped to DEV; PROD is unchanged.
const DEV_PUBLIC_SINGLE_LOGIN =
  APP_ENV === "development" && process.env.CUSTOMER_PORTAL_DEV_SINGLE_LOGIN === "true";
const SAFE_DEV_AUTH = isIsolatedTestAuthEnabled();
const OTP_TTL_MS = 10 * 60 * 1000;
const WA_OTP_TTL_MS = 5 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const consumeRateLimit = createDistributedRateLimiter({ query });

const CUSTOMER_RETURN_PREFIXES = [
  "/login", "/register", "/dashboard", "/vendor-dashboard", "/orders", "/admin",
  "/services", "/marketplace", "/jasa", "/vendor", "/freight-forwarding", "/pabean",
  "/custom-clearance", "/book", "/logistic-order-success", "/track", "/calculator",
  "/kalkulator-biaya-logistik", "/kalkulator-impor", "/order-produk", "/onboarding",
  "/pending-approval", "/account-security", "/portal-dokumen", "/portal-invoice",
  "/company-profile", "/profile", "/air-freight-booking", "/ocean-freight-booking",
  "/ocean-freight", "/service-cart",
];

function errorWithStatus(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function withTransaction(work) {
  const client = await pool.connect();
  const dbQuery = client.query.bind(client);
  try {
    await client.query("begin");
    const result = await work(dbQuery);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// A shared, transaction-scoped lock orders issue and consume for one normalized identity.
async function withOtpIdentityTransaction(channel, identity, work) {
  return withTransaction(async (dbQuery) => {
    await dbQuery("set transaction isolation level read committed");
    await dbQuery("select pg_advisory_xact_lock(hashtextextended($1::text, 0))", [`customer-portal-otp:${channel}:${identity}`]);
    return work(dbQuery);
  });
}

function oauthError(statusCode, message, code, details = {}) {
  const error = errorWithStatus(statusCode, message);
  error.oauthCode = code;
  Object.assign(error, details);
  return error;
}

function json(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 128 * 1024) throw errorWithStatus(413, "Request body is too large.");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw errorWithStatus(400, "Request body must be valid JSON.");
  }
}

function requestIp(request) {
  return trustedRateLimitPeer(request);
}

async function enforceRateLimit(key, max, windowMs) {
  if (!await consumeRateLimit(key, max, windowMs)) {
    throw errorWithStatus(429, "Terlalu banyak percobaan. Coba lagi nanti.");
  }
}

function hashToken(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function randomCode() {
  return crypto.randomInt(100000, 1000000).toString();
}

function timingSafeEqualText(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function normalizedEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function normalizePhone(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("0")) return `62${digits.slice(1)}`;
  if (digits.startsWith("8")) return `62${digits}`;
  return digits;
}

export { normalizedEmail, normalizePhone };

function validPhone(phone) {
  return /^62\d{8,13}$/.test(phone);
}

function accountIsUsable(row) {
  return ["active", null, undefined].includes(row?.account_status);
}

function publicUser(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone ?? null,
    company: row.company ?? null,
    role: row.role,
    customerType: row.customer_type ?? null,
  };
}

function loginResponse(row, token) {
  return { token, user: publicUser(row) };
}

async function findUserById(id, dbQuery = query) {
  const result = await dbQuery(
    `select id, name, email, phone, company, role, customer_type, account_status, auth_version,
            oauth_provider, oauth_id
       from public.portal_customers
      where id = $1
      limit 1`,
    [id],
  );
  return result.rows[0] ?? null;
}

async function findUserByEmail(email, dbQuery = query) {
  const result = await dbQuery(
    `select id, name, email, phone, company, role, customer_type, account_status, auth_version,
            oauth_provider, oauth_id
       from public.portal_customers
      where lower(email) = $1
      limit 1`,
    [email],
  );
  return result.rows[0] ?? null;
}

async function findUserByPhone(phone, dbQuery = query) {
  const result = await dbQuery(
    `select id, name, email, phone, company, role, customer_type, account_status, auth_version
       from public.portal_customers
      where (
        case
          when regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') like '0%'
            then '62' || substr(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 2)
          when regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') like '8%'
            then '62' || regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g')
          else regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g')
        end
      ) = $1
      order by id
      limit 2`,
    [phone],
  );
  return result.rows;
}

function normalizeRegistrationIntent(input = {}) {
  const role = input?.role === "vendor" ? "vendor" : "customer";
  const customerType = role === "customer" && input?.customerType === "company"
    ? "company"
    : role === "customer"
      ? "individual"
      : null;
  const company = typeof input?.company === "string"
    ? input.company.trim().slice(0, 200)
    : "";
  return { role, customerType, company };
}

function validateRegistrationIntent(intent) {
  if (intent.role === "vendor" && !intent.company) {
    throw errorWithStatus(400, "Nama perusahaan wajib diisi untuk vendor.");
  }
  if (intent.role === "customer" && intent.customerType === "company" && !intent.company) {
    throw errorWithStatus(400, "Nama perusahaan wajib diisi untuk customer perusahaan.");
  }
}

export async function ensureInitialOnboardingProfile(
  customerId,
  { companyName = null, fullName = null, phone = null } = {},
  dbQuery = query,
) {
  if (!Number.isFinite(Number(customerId))) {
    throw errorWithStatus(500, "Customer ID onboarding tidak valid.");
  }
  const existing = await dbQuery(
    `select id, profile_status
       from public.portal_customer_profiles
      where customer_id = $1
      order by updated_at desc nulls last, id desc
      limit 1`,
    [Number(customerId)],
  );
  if (existing.rows[0]) return existing.rows[0];

  const inserted = await dbQuery(
    `insert into public.portal_customer_profiles
      (customer_id, company_name, pic_name, pic_whatsapp, profile_status, updated_at)
     values ($1, $2, $3, $4, 'incomplete', now())
     returning id, profile_status`,
    [
      Number(customerId),
      companyName || null,
      fullName || null,
      phone || null,
    ],
  );
  return inserted.rows[0] ?? null;
}

export async function ensureInitialVendorProfile(
  customerId,
  { companyName = null, fullName = null, phone = null, email = null } = {},
  dbQuery = query,
) {
  if (!Number.isFinite(Number(customerId))) {
    throw errorWithStatus(500, "Vendor customer ID onboarding tidak valid.");
  }
  const existing = await dbQuery(
    `select id, verification_status
       from public.vendor_profiles
      where customer_id = $1
      order by updated_at desc nulls last, id desc
      limit 1`,
    [Number(customerId)],
  );
  if (existing.rows[0]) return existing.rows[0];

  const inserted = await dbQuery(
    `insert into public.vendor_profiles
      (customer_id, company_name, pic_name, phone, whatsapp, email, verification_status, updated_at)
     values ($1, $2, $3, $4, $4, $5, 'unverified', now())
     returning id, verification_status`,
    [
      Number(customerId),
      companyName || null,
      fullName || null,
      phone || null,
      email || null,
    ],
  );
  return inserted.rows[0] ?? null;
}

export async function createOrFindEmailUser(email, registrationIntent = null, dbQuery = query) {
  const existing = await findUserByEmail(email, dbQuery);
  if (existing) return { user: existing, isNew: false };

  const intent = normalizeRegistrationIntent(registrationIntent ?? {});
  if (registrationIntent) validateRegistrationIntent(intent);

  const created = await dbQuery(
    `insert into public.portal_customers
      (name, email, password_hash, role, customer_type, company, account_status)
     values ($1, $2, '', $3, $4, $5, 'active')
     on conflict do nothing
     returning id, name, email, phone, company, role, customer_type, account_status, auth_version`,
    [
      email.split("@")[0],
      email,
      intent.role,
      intent.customerType,
      intent.company || null,
    ],
  );
  const user = created.rows[0] ?? await findUserByEmail(email, dbQuery);
  const isNew = Boolean(created.rows[0]);
  if (user && isNew) {
    await ensureInitialOnboardingProfile(
      user.id,
      { companyName: intent.company || null, fullName: user.name ?? null, phone: user.phone ?? null },
      dbQuery,
    );
    if (intent.role === "vendor") {
      await ensureInitialVendorProfile(
        user.id,
        {
          companyName: intent.company || null,
          fullName: user.name ?? null,
          phone: user.phone ?? null,
          email: user.email ?? email,
        },
        dbQuery,
      );
    }
  }
  return { user, isNew };
}

export async function linkIdentity(customerId, provider, subject, dbQuery = query) {
  const normalizedProvider = String(provider).trim().toLowerCase();
  const normalizedSubject = String(subject).trim();
  if (!normalizedProvider || !normalizedSubject) {
    throw errorWithStatus(400, "Provider dan subject login diperlukan.");
  }
  const byProvider = await dbQuery(
    `select id, customer_id, subject
       from public.portal_auth_identities
      where lower(trim(provider)) = $1 and subject = $2
      limit 1`,
    [normalizedProvider, normalizedSubject],
  );
  if (byProvider.rows[0] && Number(byProvider.rows[0].customer_id) !== Number(customerId)) {
    throw errorWithStatus(409, "Identitas login sudah terhubung ke akun lain.");
  }

  const byCustomer = await dbQuery(
    `select id, customer_id, subject
       from public.portal_auth_identities
      where customer_id = $1 and lower(trim(provider)) = $2
      limit 1`,
    [customerId, normalizedProvider],
  );
  if (byCustomer.rows[0] && byCustomer.rows[0].subject !== normalizedSubject) {
    throw errorWithStatus(409, "Akun sudah memiliki identitas provider yang berbeda.");
  }

  const existing = byProvider.rows[0] ?? byCustomer.rows[0];
  if (existing) {
    await dbQuery(
      `update public.portal_auth_identities
          set last_used_at = now()
        where id = $1`,
      [existing.id],
    );
    return;
  }
  try {
    await dbQuery(
      `insert into public.portal_auth_identities
        (customer_id, provider, subject, verified_at, last_used_at)
       values ($1, $2, $3, now(), now())`,
      [customerId, normalizedProvider, normalizedSubject],
    );
  } catch (error) {
    if (error?.code === "23505") {
      const concurrentByProvider = await dbQuery(
        `select id, customer_id, subject
           from public.portal_auth_identities
          where lower(trim(provider)) = $1 and subject = $2
          limit 1`,
        [normalizedProvider, normalizedSubject],
      );
      if (
        concurrentByProvider.rows[0]
        && Number(concurrentByProvider.rows[0].customer_id) !== Number(customerId)
      ) {
        throw errorWithStatus(409, "Identitas login sudah terhubung ke akun lain.");
      }
      if (concurrentByProvider.rows[0]) {
        await dbQuery(
          `update public.portal_auth_identities
              set last_used_at = now()
            where id = $1`,
          [concurrentByProvider.rows[0].id],
        );
        return;
      }
      const concurrentByCustomer = await dbQuery(
        `select id, customer_id, subject
           from public.portal_auth_identities
          where customer_id = $1 and lower(trim(provider)) = $2
          limit 1`,
        [customerId, normalizedProvider],
      );
      if (concurrentByCustomer.rows[0]) {
        if (concurrentByCustomer.rows[0].subject !== normalizedSubject) {
          throw errorWithStatus(409, "Akun sudah memiliki identitas provider yang berbeda.");
        }
        await dbQuery(
          `update public.portal_auth_identities
              set last_used_at = now()
            where id = $1`,
          [concurrentByCustomer.rows[0].id],
        );
        return;
      }
    }
    throw error;
  }
}

async function loginUser(row, authMethod = null) {
  if (!row || !accountIsUsable(row)) {
    throw errorWithStatus(403, "Akun tidak aktif dan tidak dapat digunakan.");
  }
  if (!isPortalLoginMethodAllowed(row, authMethod)) {
    throw errorWithStatus(403, "Akun Admin DEV wajib login menggunakan Email OTP. Jalur password, Google, WhatsApp, dan login langsung tidak diizinkan.");
  }
  return loginResponse(row, createSession({ ...row, authMethod }));
}

export async function handleSignup(request, response) {
  const body = await readJson(request);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const email = normalizedEmail(body.email);
  const phone = normalizePhone(body.phone);
  const ip = requestIp(request);
  await enforceRateLimit(`signup:ip:${ip}`, 10, 60 * 60 * 1000);
  if (email) await enforceRateLimit(`signup:email:${email}`, 3, 60 * 60 * 1000);
  if (phone) await enforceRateLimit(`signup:phone:${phone}`, 3, 60 * 60 * 1000);
  const password = typeof body.password === "string" ? body.password : "";
  const role = body.role === "vendor" ? "vendor" : "customer";
  const customerType = role === "customer" && ["individual", "company"].includes(body.customerType)
    ? body.customerType
    : role === "customer"
      ? "individual"
      : null;
  const company = typeof body.company === "string" ? body.company.trim() : "";

  if (name.length < 3) throw errorWithStatus(400, "Nama minimal 3 karakter.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw errorWithStatus(400, "Format email tidak valid.");
  }
  if (!validPhone(phone)) throw errorWithStatus(400, "Nomor HP tidak valid.");
  if (password.length < 8) throw errorWithStatus(400, "Password minimal 8 karakter.");
  if (role === "vendor" && !company) throw errorWithStatus(400, "Nama perusahaan wajib diisi untuk vendor.");
  if (role === "customer" && customerType === "company" && !company) {
    throw errorWithStatus(400, "Nama perusahaan wajib diisi untuk customer perusahaan.");
  }

  const [emailUser, phoneUsers] = await Promise.all([
    findUserByEmail(email),
    findUserByPhone(phone),
  ]);
  if (emailUser || phoneUsers.length) {
    throw errorWithStatus(409, "Email atau nomor HP sudah terdaftar. Gunakan login untuk melanjutkan.");
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const user = await withTransaction(async (dbQuery) => {
    const created = await dbQuery(
      `insert into public.portal_customers
        (name, email, password_hash, phone, company, role, customer_type, account_status)
       values ($1, $2, $3, $4, $5, $6, $7, 'active')
       on conflict do nothing
       returning id, name, email, phone, company, role, customer_type, account_status, auth_version`,
      [name, email, passwordHash, phone, company || null, role, customerType],
    );
    const createdUser = created.rows[0] ?? null;
    if (!createdUser) {
      throw errorWithStatus(409, "Email atau nomor HP sudah terdaftar. Gunakan login untuk melanjutkan.");
    }
    await ensureInitialOnboardingProfile(createdUser.id, {
      companyName: company || null,
      fullName: name,
      phone,
    }, dbQuery);
    await linkIdentity(createdUser.id, "email", email, dbQuery);
    return createdUser;
  });

  const result = await loginUser(user);
  json(response, 201, result, { "Set-Cookie": sessionCookies(result.token) });
}

function smtpEnvConfig() {
  const pass = (process.env.SMTP_PASS || process.env.SMTP_PASSWORD || readDevHostingerSmtpPassword()).trim();
  const from = (process.env.SMTP_FROM ?? "").trim();
  const user = (process.env.SMTP_USER ?? from).trim();
  const host = (process.env.SMTP_HOST ?? process.env["SMTP-HOST"] ?? "smtp.hostinger.com").trim();
  const port = Number(process.env.SMTP_PORT ?? 465);
  return { pass, from, user, host, port, secure: port === 465 };
}

function smtpConfigIsUsable(config) {
  return Boolean(
    config?.pass
      && config?.from
      && config?.user
      && config?.host
      && Number.isFinite(config?.port)
      && config.port > 0,
  );
}

let smtpDbConfigCache = null;
const SMTP_DB_CONFIG_CACHE_MS = 60_000;

export async function resolveSmtpConfig(dbQuery = query) {
  const envConfig = smtpEnvConfig();
  if (smtpConfigIsUsable(envConfig)) return envConfig;

  const useCache = dbQuery === query;
  if (
    useCache
      && smtpDbConfigCache
      && smtpDbConfigCache.expiresAt > Date.now()
  ) {
    return smtpDbConfigCache.config;
  }

  let databaseConfig = {};
  try {
    const result = await dbQuery(
      `select key, value
         from public.app_config
        where upper(key) in (
          'SMTP_PASS',
          'SMTP_PASSWORD',
          'SMTP_FROM',
          'SMTP_USER',
          'SMTP_HOST',
          'SMTP-HOST',
          'SMTP_PORT'
        )`,
    );
    databaseConfig = Object.fromEntries(
      result.rows
        .filter((row) => typeof row?.key === "string" && typeof row?.value === "string")
        .map((row) => [row.key.trim().toUpperCase(), row.value.trim()]),
    );
  } catch {
    databaseConfig = {};
  }

  const from = envConfig.from || databaseConfig.SMTP_FROM || "";
  const port = Number(
    Number.isFinite(envConfig.port) && process.env.SMTP_PORT
      ? envConfig.port
      : databaseConfig.SMTP_PORT || envConfig.port || 465,
  );
  const config = {
    pass:
      envConfig.pass
      || databaseConfig.SMTP_PASS
      || databaseConfig.SMTP_PASSWORD
      || "",
    from,
    user: envConfig.user || databaseConfig.SMTP_USER || from,
    host:
      envConfig.host
      || databaseConfig.SMTP_HOST
      || databaseConfig["SMTP-HOST"]
      || "smtp.hostinger.com",
    port,
    secure: port === 465,
  };

  if (useCache) {
    smtpDbConfigCache = {
      config,
      expiresAt: Date.now() + SMTP_DB_CONFIG_CACHE_MS,
    };
  }
  return config;
}

const GOOGLE_CALLBACK_PATH = "/api/callback/google";

function normalizeGoogleRedirectBase(value) {
  let parsed;
  try {
    parsed = new URL(String(value ?? "").trim());
  } catch {
    throw errorWithStatus(503, "Konfigurasi callback Google tidak valid.");
  }

  if (
    !["http:", "https:"].includes(parsed.protocol)
    || parsed.origin === "null"
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    throw errorWithStatus(503, "Konfigurasi callback Google tidak valid.");
  }
  const productionMode =
    process.env.APP_ENV === "production"
    || process.env.NODE_ENV === "production"
    || process.env.REPLIT_DEPLOYMENT === "1";
  if (productionMode && parsed.protocol !== "https:") {
    throw errorWithStatus(503, "Konfigurasi callback Google production harus menggunakan HTTPS.");
  }

  const configuredPath = parsed.pathname.replace(/\/+$/, "");
  if (configuredPath && configuredPath !== GOOGLE_CALLBACK_PATH) {
    throw errorWithStatus(503, "Path callback Google harus /api/callback/google.");
  }

  parsed.pathname = GOOGLE_CALLBACK_PATH;
  return parsed.toString();
}

function googleRedirectBaseConfigured() {
  try {
    normalizeGoogleRedirectBase(process.env.GOOGLE_REDIRECT_BASE_URL);
    return true;
  } catch {
    return false;
  }
}

async function emailConfigured() {
  return smtpConfigIsUsable(await resolveSmtpConfig());
}

function cleanEnvValue(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (
    trimmed.length >= 2
    && (
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
      || (trimmed.startsWith("'") && trimmed.endsWith("'"))
      || (trimmed.startsWith("`") && trimmed.endsWith("`"))
    )
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function googleEnvConfig() {
  return {
    clientId: cleanEnvValue(process.env.GOOGLE_CLIENT_ID),
    clientSecret: cleanEnvValue(process.env.GOOGLE_CLIENT_SECRET),
    redirectBaseUrl: cleanEnvValue(process.env.GOOGLE_REDIRECT_BASE_URL),
  };
}

const CUSTOMER_PORTAL_GIS_CLIENT_ID = cleanEnvValue(
  process.env.GOOGLE_GIS_CLIENT_ID
    || "751551151000-fqrgt8si0pgnchqkn3pfo6nmqienv38f.apps.googleusercontent.com",
);

function googleGisClientId() {
  return CUSTOMER_PORTAL_GIS_CLIENT_ID || googleEnvConfig().clientId;
}

function googleGcpFallbackConfig() {
  return {
    clientId: cleanEnvValue(process.env.GOOGLE_GCP_FALLBACK_CLIENT_ID),
    clientSecret: cleanEnvValue(process.env.GOOGLE_GCP_FALLBACK_CLIENT_SECRET),
    redirectBaseUrl: cleanEnvValue(process.env.GOOGLE_GCP_FALLBACK_REDIRECT_BASE_URL),
  };
}

function googleConfigIsUsable(config) {
  if (!config?.clientId || !config?.clientSecret) return false;
  if (!config.redirectBaseUrl) return true;
  try {
    normalizeGoogleRedirectBase(config.redirectBaseUrl);
    return true;
  } catch {
    return false;
  }
}

let googleJwksCache = null;

function decodeGoogleJwtSegment(segment) {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

async function googleTrustedClientIds(dbQuery = query) {
  const ids = new Set();
  const gisClientId = googleGisClientId();
  if (gisClientId) ids.add(gisClientId);
  for (const config of [
    googleEnvConfig(),
    googleGcpFallbackConfig(),
    await loadGoogleDbConfig(dbQuery),
  ]) {
    if (config?.clientId) ids.add(config.clientId);
  }
  return ids;
}

async function getGoogleJwks() {
  const now = Date.now();
  if (googleJwksCache && googleJwksCache.expiresAt > now) return googleJwksCache.keys;
  const response = await fetch("https://www.googleapis.com/oauth2/v3/certs", {
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw errorWithStatus(502, "Kunci verifikasi Google tidak tersedia.");
  const payload = await response.json().catch(() => ({}));
  const keys = Array.isArray(payload?.keys) ? payload.keys : [];
  if (!keys.length) throw errorWithStatus(502, "Kunci verifikasi Google kosong.");
  const cacheControl = response.headers.get("cache-control") ?? "";
  const match = cacheControl.match(/max-age=(\d+)/i);
  const maxAge = match ? Number(match[1]) : 3600;
  googleJwksCache = {
    keys,
    expiresAt: now + Math.max(300, Math.min(maxAge, 86400)) * 1000,
  };
  return keys;
}

export async function verifyGoogleIdToken(idToken, dbQuery = query) {
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3) throw errorWithStatus(401, "Credential Google tidak valid.");

  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  let header;
  let claims;
  try {
    header = decodeGoogleJwtSegment(encodedHeader);
    claims = decodeGoogleJwtSegment(encodedPayload);
  } catch {
    throw errorWithStatus(401, "Credential Google tidak valid.");
  }

  if (header?.alg !== "RS256" || !header?.kid) {
    throw errorWithStatus(401, "Algoritma credential Google tidak valid.");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!claims?.exp || Number(claims.exp) <= nowSeconds) {
    throw errorWithStatus(401, "Credential Google sudah kedaluwarsa.");
  }
  if (claims?.iat && Number(claims.iat) > nowSeconds + 120) {
    throw errorWithStatus(401, "Waktu credential Google tidak valid.");
  }
  if (!["accounts.google.com", "https://accounts.google.com"].includes(String(claims?.iss ?? ""))) {
    throw errorWithStatus(401, "Penerbit credential Google tidak valid.");
  }

  const trustedClientIds = await googleTrustedClientIds(dbQuery);
  const audiences = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
  if (!audiences.some((aud) => trustedClientIds.has(String(aud ?? "")))) {
    throw errorWithStatus(401, "Audience credential Google tidak sesuai.");
  }

  let keys = await getGoogleJwks();
  let jwk = keys.find((key) => key?.kid === header.kid);
  if (!jwk) {
    googleJwksCache = null;
    keys = await getGoogleJwks();
    jwk = keys.find((key) => key?.kid === header.kid);
  }
  if (!jwk) throw errorWithStatus(401, "Kunci credential Google tidak ditemukan.");

  const keyObject = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const valid = crypto.verify(
    "RSA-SHA256",
    Buffer.from(`${encodedHeader}.${encodedPayload}`),
    keyObject,
    Buffer.from(encodedSignature, "base64url"),
  );
  if (!valid) throw errorWithStatus(401, "Signature credential Google tidak valid.");

  const email = normalizedEmail(claims?.email);
  if (!claims?.email_verified || !email || !claims?.sub) {
    throw errorWithStatus(401, "Email Google belum terverifikasi.");
  }

  return {
    subject: String(claims.sub),
    email,
    name: String(claims.name || email.split("@")[0]).trim().slice(0, 200),
    avatarUrl: typeof claims.picture === "string" ? claims.picture.slice(0, 1000) : null,
    emailVerified: true,
  };
}

let googleDbConfigCache = null;
const GOOGLE_DB_CONFIG_CACHE_MS = 60_000;

async function loadGoogleDbConfig(dbQuery = query) {
  let databaseConfig = {};
  try {
    const result = await dbQuery(
      `select key, value
         from public.app_config
        where upper(key) in (
          'GOOGLE_CLIENT_ID',
          'GOOGLE_CLIENT_SECRET',
          'GOOGLE_REDIRECT_BASE_URL'
        )`,
    );
    databaseConfig = Object.fromEntries(
      result.rows
        .filter((row) => typeof row?.key === "string" && typeof row?.value === "string")
        .map((row) => [row.key.trim().toUpperCase(), cleanEnvValue(row.value)]),
    );
  } catch {
    databaseConfig = {};
  }
  return {
    clientId: databaseConfig.GOOGLE_CLIENT_ID || "",
    clientSecret: databaseConfig.GOOGLE_CLIENT_SECRET || "",
    redirectBaseUrl: databaseConfig.GOOGLE_REDIRECT_BASE_URL || "",
  };
}

export async function resolveGoogleOAuthConfig(dbQuery = query) {
  const envConfig = googleEnvConfig();
  const useCache = dbQuery === query;
  if (
    useCache
      && googleDbConfigCache
      && googleDbConfigCache.expiresAt > Date.now()
  ) {
    return googleDbConfigCache.config;
  }

  const dbConfig = await loadGoogleDbConfig(dbQuery);
  const productionMode =
    process.env.APP_ENV === "production"
    || process.env.NODE_ENV === "production"
    || process.env.REPLIT_DEPLOYMENT === "1";

  // Keep Google OAuth credentials as one coherent set. In production, a
  // complete Hostinger environment set is preferred; database values are the
  // fallback. Never mix client id / secret / redirect across sources.
  const completeEnvConfig = Boolean(
    envConfig.clientId && envConfig.clientSecret && envConfig.redirectBaseUrl,
  );
  const config = productionMode && completeEnvConfig && googleConfigIsUsable(envConfig)
    ? envConfig
    : googleConfigIsUsable(dbConfig)
      ? dbConfig
      : envConfig;

  if (useCache) {
    googleDbConfigCache = {
      config,
      expiresAt: Date.now() + GOOGLE_DB_CONFIG_CACHE_MS,
    };
  }
  return config;
}

function googleConfigFingerprint(config) {
  return crypto
    .createHash("sha256")
    .update(`${config?.clientId ?? ""}\n${config?.clientSecret ?? ""}\n${config?.redirectBaseUrl ?? ""}`)
    .digest("hex")
    .slice(0, 20);
}

async function googleConfigCandidates(dbQuery = query) {
  const envConfig = googleEnvConfig();
  const gcpConfig = googleGcpFallbackConfig();
  const dbConfig = await loadGoogleDbConfig(dbQuery);
  return [
    { source: "hostinger_env", config: envConfig },
    { source: "gcp_secret_manager", config: gcpConfig },
    { source: "database_fallback", config: dbConfig },
  ].filter(({ config }, index, all) => (
    googleConfigIsUsable(config)
    && all.findIndex((entry) => googleConfigFingerprint(entry.config) === googleConfigFingerprint(config)) === index
  ));
}

async function googleConfigBySource(source, dbQuery = query) {
  const candidates = await googleConfigCandidates(dbQuery);
  return candidates.find((candidate) => candidate.source === source) ?? null;
}

export async function resolveWorkingGoogleOAuthConfig(dbQuery = query) {
  const candidates = await googleConfigCandidates(dbQuery);

  for (const candidate of candidates) {
    const status = await probeGoogleCredentialPair(candidate.config);
    if (status === "configured") {
      return { ...candidate.config, source: candidate.source, status };
    }
  }

  const fallback = candidates[0] ?? { source: "unconfigured", config: googleEnvConfig() };
  const status = googleConfigIsUsable(fallback.config)
    ? await probeGoogleCredentialPair(fallback.config)
    : "unconfigured";
  return { ...fallback.config, source: fallback.source, status };
}

async function fonnteStatus() {
  const token = await resolveCustomerPortalFonnteToken();
  if (!token) return { status: "unconfigured" };
  if (SAFE_DEV_AUTH) return { status: "test" };
  try {
    const response = await fetch("https://api.fonnte.com/device", {
      method: "POST",
      headers: { Authorization: token },
      signal: AbortSignal.timeout(8_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body?.status === false || body?.status === "false") {
      return { status: "unavailable" };
    }
    return { status: "pass" };
  } catch {
    return { status: "unavailable" };
  }
}

let googleCredentialProbeCache = null;
const GOOGLE_CREDENTIAL_PROBE_CACHE_MS = 5 * 60_000;

async function probeGoogleCredentialPair(config) {
  if (!googleConfigIsUsable(config)) return "unconfigured";
  if (
    googleCredentialProbeCache
    && googleCredentialProbeCache.expiresAt > Date.now()
    && googleCredentialProbeCache.fingerprint === googleConfigFingerprint(config)
  ) {
    return googleCredentialProbeCache.status;
  }
  try {
    const redirectUri = normalizeGoogleRedirectBase(
      config.redirectBaseUrl || "https://cstlogistic.co.id/api/callback/google",
    );
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: "cst-diagnostic-invalid-code",
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }).toString(),
      signal: AbortSignal.timeout(8_000),
    });
    const body = await response.json().catch(() => ({}));
    const providerError = typeof body?.error === "string" ? body.error : "";
    // With a deliberately invalid auth code, valid credentials should produce
    // invalid_grant. invalid_client means the client id / secret pair is wrong.
    const status = providerError === "invalid_client"
      ? "invalid_client"
      : providerError === "invalid_grant"
        ? "configured"
        : response.ok
          ? "configured"
          : providerError || "unavailable";
    googleCredentialProbeCache = {
      fingerprint: googleConfigFingerprint(config),
      status,
      expiresAt: Date.now() + GOOGLE_CREDENTIAL_PROBE_CACHE_MS,
    };
    return status;
  } catch {
    return "unavailable";
  }
}

export async function authCapabilities() {
  const [whatsappStatus, googleConfig, emailReady] = await Promise.all([
    fonnteStatus(),
    resolveWorkingGoogleOAuthConfig(),
    emailConfigured(),
  ]);
  const googleReady = googleConfigIsUsable(googleConfig);
  const googleStatus = googleReady ? googleConfig.status : "unconfigured";
  const runtimeGoogleEnv = googleEnvConfig();
  const googleEnvComplete = Boolean(
    runtimeGoogleEnv.clientId && runtimeGoogleEnv.clientSecret && runtimeGoogleEnv.redirectBaseUrl,
  );
  const googleConfigSource = googleConfig.source ?? "unconfigured";

  return {
    google: Boolean(googleGisClientId()),
    googleClientId: googleGisClientId(),
    emailOtp: SAFE_DEV_AUTH || emailReady,
    whatsapp: SAFE_DEV_AUTH || whatsappStatus.status === "pass",
    password: true,
    providerStatus: {
      google: googleGisClientId() ? "gis_configured" : "unconfigured",
      googlePrimary: "google_identity_services",
      legacyGoogleOauth: googleStatus,
      googleConfigSource,
      googleEnvComplete,
      email: SAFE_DEV_AUTH ? "test" : emailReady ? "configured" : "unconfigured",
      whatsapp: whatsappStatus.status,
    },
    devLogin: SAFE_DEV_AUTH,
  };
}

async function sendEmailOtp(email, code) {
  if (SAFE_DEV_AUTH) return;
  const config = await resolveSmtpConfig();
  if (!smtpConfigIsUsable(config)) {
    throw errorWithStatus(503, "Layanan email belum dikonfigurasi. Hubungi admin.");
  }
  const transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.pass },
  });
  await transporter.sendMail({
    from: config.from,
    to: email,
    subject: "Verifikasi Login — CST Portal",
    text: `Kode OTP Anda: ${code}\nKode berlaku selama 10 menit.\nJangan bagikan kode ini kepada siapa pun.`,
    html: `<p>Kode OTP Anda</p><p style="font-size:32px;font-weight:700;letter-spacing:8px">${code}</p><p>Kode berlaku selama 10 menit. Jangan bagikan kode ini kepada siapa pun.</p>`,
  });
}


async function sendPasswordResetEmail(email, resetUrl) {
  if (SAFE_DEV_AUTH) return;
  const config = await resolveSmtpConfig();
  if (!smtpConfigIsUsable(config)) {
    throw errorWithStatus(503, "Layanan email belum dikonfigurasi. Hubungi admin.");
  }
  const transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.pass },
  });
  await transporter.sendMail({
    from: config.from,
    to: email,
    subject: "Reset Password — CST Portal",
    text: `Gunakan link berikut untuk membuat password baru:\n\n${resetUrl}\n\nLink berlaku selama 30 menit. Jika Anda tidak meminta reset password, abaikan email ini.`,
  });
}

function passwordResetOrigin(request) {
  const configured = String(process.env.PORTAL_PUBLIC_ORIGIN ?? "").trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === "https:" || (!IS_PRODUCTION && parsed.protocol === "http:")) {
        return parsed.origin;
      }
    } catch {
      // Fall through to canonical/default origin.
    }
  }
  return IS_PRODUCTION ? "https://cstlogistic.co.id" : requestOrigin(request);
}

async function sendWhatsAppOtp(phone, code) {
  if (SAFE_DEV_AUTH) return;
  const token = await resolveCustomerPortalFonnteToken();
  if (!token) throw errorWithStatus(503, "WhatsApp Customer Portal belum dikonfigurasi.");
  const response = await fetch("https://api.fonnte.com/send", {
    method: "POST",
    headers: {
      Authorization: token,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      target: phone,
      message: `🔐 Verifikasi Login\n\nKode OTP Anda: *${code}*\n\nKode berlaku selama 5 menit.\nJangan bagikan kode ini kepada siapa pun.`,
    }).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body?.status === false || body?.status === "false") {
    throw new Error("Fonnte menolak pengiriman OTP.");
  }
}

export async function handleCapabilities(response) {
  json(response, 200, await authCapabilities());
}

export async function handleGoogleIdToken(request, response) {
  const body = await readJson(request);
  const credential = typeof body?.credential === "string" ? body.credential : "";
  if (!credential) throw errorWithStatus(400, "Credential Google wajib diisi.");

  const registration = normalizeRegistrationIntent(body?.registration ?? null);
  if (registration) validateRegistrationIntent(registration);

  const ip = requestIp(request);
  await enforceRateLimit(`google-id-token:ip:${ip}`, 20, 15 * 60 * 1000);

  const user = await withTransaction(async (dbQuery) => {
    const profile = await verifyGoogleIdToken(credential, dbQuery);
    return googleResolveUser(profile, dbQuery, registration);
  });
  const result = await loginUser(user);
  json(
    response,
    200,
    { success: true, user: result.user },
    { "Set-Cookie": sessionCookies(result.token) },
  );
}


export async function handlePasswordLogin(request, response) {
  const body = await readJson(request);
  const email = normalizedEmail(body.email);
  const password = typeof body.password === "string" ? body.password : "";
  if (!email || !password) throw errorWithStatus(400, "Email dan password wajib diisi.");

  const ip = requestIp(request);
  await enforceRateLimit(`password-login:ip:${ip}`, 10, 15 * 60 * 1000);
  await enforceRateLimit(`password-login:email:${email}`, 10, 15 * 60 * 1000);

  const result = await query(
    `select id, name, email, phone, company, role, customer_type, account_status, auth_version, password_hash
       from public.portal_customers
      where lower(trim(email)) = $1
      limit 1`,
    [email],
  );
  const user = result.rows[0];
  if (
    !user
    || !accountIsUsable(user)
    || !user.password_hash
    || !(await bcrypt.compare(password, user.password_hash))
  ) {
    throw errorWithStatus(401, "Email atau password salah.");
  }

  const login = await loginUser(user);
  json(response, 200, login, { "Set-Cookie": sessionCookies(login.token) });
}

export async function handleForgotPassword(request, response) {
  const body = await readJson(request);
  const email = normalizedEmail(body.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw errorWithStatus(400, "Format email tidak valid.");
  }

  const ip = requestIp(request);
  await enforceRateLimit(`forgot-password:ip:${ip}`, 5, 15 * 60 * 1000);
  await enforceRateLimit(`forgot-password:email:${email}`, 3, 60 * 60 * 1000);

  if (!SAFE_DEV_AUTH && !(await emailConfigured())) {
    throw errorWithStatus(503, "Layanan email belum dikonfigurasi. Hubungi admin.");
  }

  const genericMessage = "Jika email terdaftar, link reset password akan dikirim.";
  const userResult = await query(
    `select id, email, account_status
       from public.portal_customers
      where lower(trim(email)) = $1
      limit 1`,
    [email],
  );
  const user = userResult.rows[0] ?? null;
  if (!user || !accountIsUsable(user)) {
    json(response, 200, { message: genericMessage });
    return;
  }

  const rawToken = crypto.randomBytes(32).toString("base64url");
  const tokenHash = hashToken(rawToken);
  const created = await withTransaction(async (dbQuery) => {
    await dbQuery(
      `update public.portal_password_reset_tokens
          set used_at = coalesce(used_at, now())
        where customer_id = $1 and used_at is null`,
      [user.id],
    );
    return dbQuery(
      `insert into public.portal_password_reset_tokens
        (customer_id, email, token_hash, request_ip, expires_at)
       values ($1, $2, $3, $4, now() + interval '30 minutes')
       returning id`,
      [user.id, email, tokenHash, ip],
    );
  });
  const tokenId = created.rows[0]?.id;
  if (!tokenId) throw errorWithStatus(500, "Gagal menyiapkan reset password.");

  const resetUrl = new URL("/reset-password", passwordResetOrigin(request));
  resetUrl.searchParams.set("token", rawToken);
  resetUrl.searchParams.set("email", email);

  try {
    await sendPasswordResetEmail(email, resetUrl.toString());
  } catch (error) {
    await query(
      "delete from public.portal_password_reset_tokens where id = $1 and used_at is null",
      [tokenId],
    );
    throw errorWithStatus(503, "Gagal mengirim email reset password. Coba lagi.");
  }

  json(response, 200, {
    message: genericMessage,
    ...(SAFE_DEV_AUTH ? { _dev_reset_url: resetUrl.toString() } : {}),
  });
}

export async function handleResetPasswordWithToken(request, response) {
  const body = await readJson(request);
  const email = normalizedEmail(body.email);
  const rawToken = typeof body.token === "string" ? body.token.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";

  if (!email || rawToken.length < 32) {
    throw errorWithStatus(400, "Link reset password tidak valid.");
  }
  if (password.length < 8 || password.length > 128) {
    throw errorWithStatus(400, "Password harus 8–128 karakter.");
  }

  const ip = requestIp(request);
  await enforceRateLimit(`reset-password:ip:${ip}`, 10, 15 * 60 * 1000);
  await enforceRateLimit(`reset-password:email:${email}`, 10, 15 * 60 * 1000);

  const tokenHash = hashToken(rawToken);
  const passwordHash = await bcrypt.hash(password, 12);

  await withTransaction(async (dbQuery) => {
    const reset = await dbQuery(
      `select r.id, r.customer_id
         from public.portal_password_reset_tokens r
         join public.portal_customers c on c.id = r.customer_id
        where r.token_hash = $1
          and lower(trim(r.email)) = $2
          and lower(trim(c.email)) = $2
          and r.used_at is null
          and r.expires_at > now()
        limit 1
        for update`,
      [tokenHash, email],
    );
    const row = reset.rows[0];
    if (!row) throw errorWithStatus(400, "Link reset password tidak valid atau sudah kadaluarsa.");

    await dbQuery(
      "update public.portal_customers set password_hash = $1, auth_version = auth_version + 1 where id = $2",
      [passwordHash, row.customer_id],
    );
    await dbQuery(
      "update public.portal_password_reset_tokens set used_at = now() where id = $1",
      [row.id],
    );
    await dbQuery(
      `update public.portal_password_reset_tokens
          set used_at = coalesce(used_at, now())
        where customer_id = $1 and id <> $2 and used_at is null`,
      [row.customer_id, row.id],
    );
    await dbQuery(
      "delete from public.trusted_devices where phone in (select phone from public.portal_customers where id = $1)",
      [row.customer_id],
    );
  });

  json(response, 200, { ok: true, message: "Password berhasil diubah. Silakan login kembali." });
}

export async function handleEmailOtpRequest(request, response) {
  const body = await readJson(request);
  const email = normalizedEmail(body.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw errorWithStatus(400, "Format email tidak valid.");
  }
  if (email.endsWith("@gmaol.com")) {
    throw errorWithStatus(400, "Domain email tampaknya salah. Gunakan @gmail.com.");
  }

  const ip = requestIp(request);
  await enforceRateLimit(`email-otp-request:ip:${ip}`, 5, 15 * 60 * 1000);
  await enforceRateLimit(`email-otp-request:email:${email}`, 3, 10 * 60 * 1000);

  try {
    const code = randomCode();
    const codeHash = await bcrypt.hash(code, 10);
    const inserted = await withOtpIdentityTransaction("email", email, async (dbQuery) => {
      const recent = await dbQuery(
        `select count(*)::int as count
           from public.portal_email_otp_codes
          where email = $1
            and created_at >= clock_timestamp() - interval '10 minutes'`,
        [email],
      );
      if (Number(recent.rows[0]?.count ?? 0) >= 3) {
        throw errorWithStatus(429, "Terlalu banyak permintaan OTP. Coba lagi nanti.");
      }
      return dbQuery(
        `insert into public.portal_email_otp_codes (email, code_hash, created_at, expires_at)
         values ($1, $2, clock_timestamp(), clock_timestamp() + interval '10 minutes')
         returning id`,
        [email, codeHash],
      );
    });
    const challengeId = inserted.rows[0]?.id;

    if (!SAFE_DEV_AUTH && !(await emailConfigured())) {
      await query("update public.portal_email_otp_codes set expires_at = now() where id = $1 and verified = false", [challengeId]).catch(() => {});
      throw errorWithStatus(503, "Layanan email belum dikonfigurasi. Hubungi admin.");
    }

    try {
      await sendEmailOtp(email, code);
    } catch {
      await query("update public.portal_email_otp_codes set expires_at = now() where id = $1 and verified = false", [challengeId]).catch(() => {});
      throw errorWithStatus(503, "Gagal mengirim email OTP. Periksa alamat email lalu coba lagi.");
    }

    json(response, 200, {
      message: SAFE_DEV_AUTH ? "Dev mode: OTP tersedia untuk pengujian aman." : "Kode OTP telah dikirim ke email Anda.",
      ...(SAFE_DEV_AUTH ? { _dev_code: code } : {}),
    });
  } catch (error) {
    if (Number.isInteger(error?.statusCode)) throw error;
    console.error("[email-otp] request failed", {
      code: error?.code ?? null,
      message: error?.message ?? String(error),
    });
    throw errorWithStatus(503, "Layanan OTP email sedang bermasalah. Coba lagi beberapa saat.");
  }
}
export async function handleEmailOtpVerify(request, response) {
  const body = await readJson(request);
  const email = normalizedEmail(body.email);
  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (!email || !/^\d{6}$/.test(code)) throw errorWithStatus(400, "Email dan kode OTP diperlukan.");
  const ip = requestIp(request);
  await enforceRateLimit(`email-otp-verify:ip:${ip}`, 10, 15 * 60 * 1000);
  await enforceRateLimit(`email-otp-verify:email:${email}`, 10, 15 * 60 * 1000);

  const latest = await query(
    `select id, code_hash, attempts, expires_at, verified
       from public.portal_email_otp_codes
      where email = $1
      order by created_at desc, id desc
      limit 1`,
    [email],
  );
  const challenge = latest.rows[0];
  if (!challenge || challenge.verified !== false) throw errorWithStatus(401, "Tidak ada OTP aktif. Minta kode baru.");
  if (new Date(challenge.expires_at).getTime() <= Date.now()) {
    throw errorWithStatus(401, "Kode OTP sudah kadaluarsa.");
  }
  if (Number(challenge.attempts) >= 5) throw errorWithStatus(429, "Terlalu banyak percobaan. Minta OTP baru.");
  if (!(await bcrypt.compare(code, challenge.code_hash))) {
    await query(
      `update public.portal_email_otp_codes
          set attempts = attempts + 1
        where id = $1 and verified = false and attempts < 5`,
      [challenge.id],
    );
    throw errorWithStatus(401, "Kode OTP salah.");
  }

  const registrationIntent = normalizeRegistrationIntent({
    role: body.role,
    customerType: body.customerType,
    company: body.company,
  });
  const hasRegistrationIntent =
    body.role === "vendor"
    || body.role === "customer"
    || body.customerType != null
    || body.company != null;
  if (hasRegistrationIntent) validateRegistrationIntent(registrationIntent);

  const created = await withOtpIdentityTransaction("email", email, async (dbQuery) => {
    const consumed = await dbQuery(
      `update public.portal_email_otp_codes as otp
          set verified = true, expires_at = now()
        where otp.id = $1 and otp.verified = false and otp.expires_at > clock_timestamp() and otp.attempts < 5
          and not exists (
            select 1 from public.portal_email_otp_codes newer
            where newer.email = otp.email
              and (newer.created_at, newer.id) > (otp.created_at, otp.id)
          )
        returning id`,
      [challenge.id],
    );
    if (!consumed.rows[0]) throw errorWithStatus(401, "OTP sudah digunakan. Minta kode baru.");

    const account = await createOrFindEmailUser(
      email,
      hasRegistrationIntent ? registrationIntent : null,
      dbQuery,
    );
    if (!account.user) throw errorWithStatus(500, "Akun portal gagal disiapkan.");
    await linkIdentity(account.user.id, "email", email, dbQuery);
    return account;
  });

  const result = await loginUser(created.user, "email_otp");
  json(response, 200, { ...result, isNew: created.isNew }, { "Set-Cookie": sessionCookies(result.token) });
}

export async function handleWaOtpRequest(request, response) {
  const body = await readJson(request);
  const phone = normalizePhone(body.phone);
  if (!validPhone(phone)) throw errorWithStatus(400, "Nomor HP tidak valid.");
  const ip = requestIp(request);
  await enforceRateLimit(`wa-otp-request:ip:${ip}`, 10, 15 * 60 * 1000);
  await enforceRateLimit(`wa-otp-request:phone:${phone}`, 3, 10 * 60 * 1000);

  const code = randomCode();
  const codeHash = await bcrypt.hash(code, 10);
  const inserted = await withOtpIdentityTransaction("wa-login", phone, async (dbQuery) => {
    const recent = await dbQuery(
      `select count(*)::int as count
         from public.wa_otp_codes
        where phone = $1 and purpose = 'login'
          and created_at >= clock_timestamp() - interval '10 minutes'`,
      [phone],
    );
    if (Number(recent.rows[0]?.count ?? 0) >= 3) {
      throw errorWithStatus(429, "Terlalu banyak permintaan OTP. Coba lagi nanti.");
    }
    return dbQuery(
      `insert into public.wa_otp_codes (phone, code_hash, purpose, created_at, expires_at)
       values ($1, $2, 'login', clock_timestamp(), clock_timestamp() + interval '5 minutes')
       returning id`,
      [phone, codeHash],
    );
  });
  const challengeId = inserted.rows[0]?.id;
  if (!SAFE_DEV_AUTH && !(await customerPortalFonnteConfigured())) {
    await query("update public.wa_otp_codes set expires_at = now() where id = $1 and verified = false", [challengeId]);
    throw errorWithStatus(503, "Layanan WhatsApp belum dikonfigurasi. Hubungi admin.");
  }
  try {
    await sendWhatsAppOtp(phone, code);
  } catch {
    await query("update public.wa_otp_codes set expires_at = now() where id = $1 and verified = false", [challengeId]);
    throw errorWithStatus(503, "Gagal mengirim OTP via WhatsApp. Coba lagi.");
  }
  json(response, 200, {
    phone,
    message: SAFE_DEV_AUTH ? "Dev mode: OTP tersedia untuk pengujian aman." : "OTP telah dikirim ke WhatsApp Anda.",
    ...(SAFE_DEV_AUTH ? { _dev_code: code } : {}),
  });
}

export async function handleWaOtpVerify(request, response) {
  const body = await readJson(request);
  const phone = normalizePhone(body.phone);
  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (!validPhone(phone) || !/^\d{6}$/.test(code)) {
    throw errorWithStatus(400, "Nomor HP dan kode OTP diperlukan.");
  }
  await enforceRateLimit(`wa-otp-verify:ip:${requestIp(request)}`, 10, 15 * 60 * 1000);
  await enforceRateLimit(`wa-otp-verify:phone:${phone}`, 10, 15 * 60 * 60 * 1000);

  const latest = await query(
    `select id, code_hash, attempts, expires_at, verified
       from public.wa_otp_codes
      where phone = $1 and purpose = 'login'
      order by created_at desc, id desc
      limit 1`,
    [phone],
  );
  const challenge = latest.rows[0];
  if (!challenge || challenge.verified !== false) throw errorWithStatus(400, "OTP tidak ditemukan atau sudah digunakan. Minta OTP baru.");
  if (new Date(challenge.expires_at).getTime() <= Date.now()) throw errorWithStatus(400, "OTP kadaluarsa. Minta OTP baru.");
  if (Number(challenge.attempts) >= 5) throw errorWithStatus(429, "Terlalu banyak percobaan. Minta OTP baru.");
  if (!(await bcrypt.compare(code, challenge.code_hash))) {
    await query(
      `update public.wa_otp_codes
          set attempts = attempts + 1
        where id = $1 and verified = false and attempts < 5`,
      [challenge.id],
    );
    throw errorWithStatus(400, "Kode OTP salah.");
  }

  const verifyToken = crypto.randomBytes(32).toString("hex");
  const consumed = await withOtpIdentityTransaction("wa-login", phone, (dbQuery) => dbQuery(
    `update public.wa_otp_codes as otp
        set verified = true,
            verify_token = null,
            verify_token_hash = $2,
            expires_at = clock_timestamp() + interval '10 minutes'
      where otp.id = $1 and otp.verified = false and otp.expires_at > clock_timestamp() and otp.attempts < 5
        and otp.purpose = 'login'
        and not exists (
          select 1 from public.wa_otp_codes newer
          where newer.phone = otp.phone and newer.purpose = otp.purpose
            and (newer.created_at, newer.id) > (otp.created_at, otp.id)
        )
      returning id`,
    [challenge.id, hashToken(verifyToken)],
  ));
  if (!consumed.rows[0]) throw errorWithStatus(400, "OTP sudah digunakan. Minta OTP baru.");
  json(response, 200, { verifyToken, phone });
}

export async function handleWaLogin(request, response) {
  const body = await readJson(request);
  const verifyToken = typeof body.verifyToken === "string" ? body.verifyToken : "";
  if (!verifyToken) throw errorWithStatus(400, "Token verifikasi diperlukan.");
  const tokenHash = hashToken(verifyToken);
  const rememberDays = Number(body.rememberDays);
  const completed = await withTransaction(async (dbQuery) => {
    const challengeResult = await dbQuery(
      `select id, phone, expires_at
         from public.wa_otp_codes
        where verify_token_hash = $1 and verified = true and purpose = 'login'
          and expires_at > clock_timestamp()
        limit 1 for update`,
      [tokenHash],
    );
    const challenge = challengeResult.rows[0];
    if (!challenge) throw errorWithStatus(400, "Token verifikasi tidak valid atau kadaluarsa.");
    const users = await findUserByPhone(challenge.phone, dbQuery);
    // Preserve the token when the phone needs the registration flow.
    if (!users.length) return { notRegistered: true };
    if (users.length > 1) throw errorWithStatus(409, "Akun ambigu untuk nomor ini. Hubungi admin.");
    if (!accountIsUsable(users[0])) throw errorWithStatus(403, "Akun tidak aktif dan tidak dapat digunakan.");
    const consumed = await dbQuery(
      `update public.wa_otp_codes
          set verify_token = null, verify_token_hash = null, expires_at = now()
        where id = $1 and verify_token_hash = $2 and verified = true
          and purpose = 'login' and expires_at > clock_timestamp()
        returning id`,
      [challenge.id, tokenHash],
    );
    if (!consumed.rows[0]) throw errorWithStatus(400, "Token verifikasi sudah digunakan atau kadaluarsa.");
    await linkIdentity(users[0].id, "whatsapp", challenge.phone, dbQuery);
    let deviceToken;
    if (Number.isFinite(rememberDays) && rememberDays > 0 && rememberDays <= 90) {
      deviceToken = crypto.randomBytes(32).toString("hex");
      const deviceHash = hashToken(deviceToken);
      await dbQuery(
        `insert into public.trusted_devices (phone, device_token, device_token_hash, expires_at)
         values ($1, $2, $2, now() + ($3 * interval '1 day'))`,
        [challenge.phone, deviceHash, rememberDays],
      );
    }
    return { result: await loginUser(users[0]), deviceToken };
  });
  if (completed.notRegistered) {
    json(response, 404, { message: "Nomor HP belum terdaftar.", notRegistered: true });
    return;
  }
  json(response, 200, { ...completed.result, deviceToken: completed.deviceToken }, { "Set-Cookie": sessionCookies(completed.result.token) });
}

export async function handleWaRegister(request, response) {
  const body = await readJson(request);
  const verifyToken = typeof body.verifyToken === "string" ? body.verifyToken : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const role = body.role === "vendor" ? "vendor" : "customer";
  const customerType = role === "customer" && ["individual", "company"].includes(body.customerType)
    ? body.customerType
    : role === "customer"
      ? "individual"
      : null;
  const company = typeof body.company === "string" ? body.company.trim() : "";
  const email = normalizedEmail(body.email);
  if (!verifyToken || name.length < 3) {
    throw errorWithStatus(400, "Token verifikasi dan nama wajib diisi.");
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw errorWithStatus(400, "Format email tidak valid.");
  }
  if (role === "vendor" && !company) throw errorWithStatus(400, "Nama perusahaan wajib diisi untuk vendor.");
  if (role === "customer" && customerType === "company" && !company) {
    throw errorWithStatus(400, "Nama perusahaan wajib diisi untuk customer perusahaan.");
  }

  const tokenHash = hashToken(verifyToken);
  const rememberDays = Number(body.rememberDays);
  const shouldRemember = Number.isFinite(rememberDays) && rememberDays > 0 && rememberDays <= 90;
  const deviceToken = shouldRemember ? crypto.randomBytes(32).toString("hex") : undefined;

  const user = await withTransaction(async (dbQuery) => {
    const claimed = await dbQuery(
      `update public.wa_otp_codes
          set verify_token = null, verify_token_hash = null, expires_at = now()
        where verify_token_hash = $1
          and verified = true
          and purpose = 'login'
          and expires_at > now()
        returning phone`,
      [tokenHash],
    );
    const challenge = claimed.rows[0];
    if (!challenge) throw errorWithStatus(400, "Token verifikasi tidak valid, kadaluarsa, atau sudah digunakan.");

    const phone = normalizePhone(challenge.phone);
    const [phoneUsers, emailUser] = await Promise.all([
      findUserByPhone(phone, dbQuery),
      email ? findUserByEmail(email, dbQuery) : Promise.resolve(null),
    ]);
    if (phoneUsers.length || emailUser) {
      throw errorWithStatus(409, "Nomor HP atau email sudah terdaftar. Gunakan login untuk melanjutkan.");
    }

    const accountEmail = email || `${phone}@wa.local`;
    const created = await dbQuery(
      `insert into public.portal_customers
        (name, email, password_hash, phone, company, role, customer_type, account_status)
       values ($1, $2, '', $3, $4, $5, $6, 'active')
       on conflict do nothing
       returning id, name, email, phone, company, role, customer_type, account_status, auth_version`,
      [name, accountEmail, phone, company || null, role, customerType],
    );
    const createdUser = created.rows[0] ?? null;
    if (!createdUser) {
      throw errorWithStatus(409, "Akun dengan email atau nomor HP tersebut sudah terdaftar.");
    }

    await ensureInitialOnboardingProfile(createdUser.id, {
      companyName: company || null,
      fullName: name,
      phone,
    }, dbQuery);
    await linkIdentity(createdUser.id, "whatsapp", phone, dbQuery);
    if (email) await linkIdentity(createdUser.id, "email", email, dbQuery);

    if (deviceToken) {
      const deviceHash = hashToken(deviceToken);
      await dbQuery(
        `insert into public.trusted_devices (phone, device_token, device_token_hash, expires_at)
         values ($1, $2, $2, now() + ($3 * interval '1 day'))`,
        [phone, deviceHash, rememberDays],
      );
    }

    return createdUser;
  });

  const result = await loginUser(user);
  json(response, 201, { ...result, deviceToken }, { "Set-Cookie": sessionCookies(result.token) });
}

export async function handleWaTrustedLogin(request, response) {
  const body = await readJson(request);
  const phone = normalizePhone(body.phone);
  const deviceToken = typeof body.deviceToken === "string" ? body.deviceToken : "";
  if (!validPhone(phone) || !deviceToken) throw errorWithStatus(400, "phone dan deviceToken diperlukan.");
  await enforceRateLimit(`wa-trusted-login:ip:${requestIp(request)}`, 20, 15 * 60 * 1000);
  const tokenHash = hashToken(deviceToken);
  const device = await query(
    `select id, phone, expires_at
       from public.trusted_devices
      where (device_token_hash = $1 or device_token = $1)
        and (
          case
            when regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') like '0%'
              then '62' || substr(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 2)
            when regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') like '8%'
              then '62' || regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g')
            else regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g')
          end
        ) = $2
      limit 1`,
    [tokenHash, phone],
  );
  if (!device.rows[0]) throw errorWithStatus(401, "Perangkat tidak dikenali.");
  if (new Date(device.rows[0].expires_at).getTime() <= Date.now()) {
    await query("delete from public.trusted_devices where id = $1", [device.rows[0].id]);
    throw errorWithStatus(401, "Sesi perangkat kadaluarsa.");
  }
  const users = await findUserByPhone(phone);
  if (users.length !== 1) throw errorWithStatus(401, "Akun tidak ditemukan.");
  await query(
    `update public.trusted_devices
        set expires_at = now() + interval '30 days'
      where id = $1`,
    [device.rows[0].id],
  );
  const result = await loginUser(users[0]);
  json(response, 200, result, { "Set-Cookie": sessionCookies(result.token) });
}

function safeReturnTo(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return "/login";
  const pathname = value.split(/[?#]/, 1)[0];
  return pathname === "/" || CUSTOMER_RETURN_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  ) ? value : "/login";
}

function requestOrigin(request) {
  const protocol = request.headers["x-forwarded-proto"] ?? (IS_PRODUCTION ? "https" : "http");
  const host = request.headers["x-forwarded-host"] ?? request.headers.host ?? "localhost";
  return `${String(protocol).split(",")[0].trim()}://${String(host).split(",")[0].trim()}`;
}

export function googleRedirectUri(request, config = googleEnvConfig()) {
  const base = config.redirectBaseUrl || requestOrigin(request);
  return normalizeGoogleRedirectBase(base);
}

function signedOAuthState(state, returnTo, issuedAt, registration = null, googleSource = null) {
  const registrationPayload = JSON.stringify(registration ?? null);
  return crypto.createHmac("sha256", process.env.SESSION_SECRET)
    .update(`${state}|${returnTo}|${issuedAt}|${registrationPayload}|${googleSource ?? ""}`)
    .digest("base64url");
}

function oauthStateCookie(state, returnTo, issuedAt, registration = null, googleSource = null) {
  const payload = Buffer.from(
    JSON.stringify({ state, returnTo, issuedAt, registration, googleSource }),
  ).toString("base64url");
  const signature = signedOAuthState(state, returnTo, issuedAt, registration, googleSource);
  const secure = IS_PRODUCTION || DEV_PUBLIC_SINGLE_LOGIN ? "; Secure" : "";
  return `portal_oauth_state=${payload}.${signature}; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=600`;
}

function readCookie(request, name) {
  for (const part of String(request.headers.cookie ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return "";
}

function clearOAuthStateCookie() {
  return `portal_oauth_state=; Path=/; HttpOnly; SameSite=Lax${IS_PRODUCTION || DEV_PUBLIC_SINGLE_LOGIN ? "; Secure" : ""}; Max-Age=0`;
}

function redirect(response, location, cookies = []) {
  response.writeHead(302, { Location: location, "Cache-Control": "no-store", "Set-Cookie": cookies });
  response.end();
}

function googleFailureTargetWithCode(returnTo = "/login", code = "google_callback_failed") {
  const target = safeReturnTo(returnTo);
  const params = new URLSearchParams({
    oauth_error: "google_callback_failed",
    oauth_code: code,
  });
  return `${target}${target.includes("?") ? "&" : "?"}${params.toString()}`;
}

export async function handleGoogleStart(request, response, url) {
  const googleConfig = await resolveWorkingGoogleOAuthConfig();
  if (!googleConfigIsUsable(googleConfig) || googleConfig.status !== "configured") {
    json(response, 503, { message: "Login Google belum dikonfigurasi." });
    return;
  }
  const returnTo = safeReturnTo(url.searchParams.get("returnTo"));
  const isRegistration = url.searchParams.get("portal") === "1";
  const registration = isRegistration
    ? normalizeRegistrationIntent({
        role: url.searchParams.get("role"),
        customerType: url.searchParams.get("customerType"),
        company: url.searchParams.get("company"),
      })
    : null;
  if (registration) validateRegistrationIntent(registration);
  const state = crypto.randomBytes(32).toString("hex");
  const issuedAt = Date.now();
  const params = new URLSearchParams({
    client_id: googleConfig.clientId,
    redirect_uri: googleRedirectUri(request, googleConfig),
    response_type: "code",
    scope: "openid email profile",
    access_type: "online",
    prompt: "select_account",
    state,
  });
  redirect(
    response,
    `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    [oauthStateCookie(state, returnTo, issuedAt, registration, googleConfig.source)],
  );
}

async function exchangeGoogleCode(request, code, googleConfig) {
  const redirectUri = googleRedirectUri(request, googleConfig);
  const params = new URLSearchParams({
    code,
    client_id: googleConfig.clientId,
    client_secret: googleConfig.clientSecret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
    signal: AbortSignal.timeout(10_000),
  });
  const tokenBody = await tokenResponse.json().catch(() => ({}));
  return { tokenResponse, tokenBody };
}

async function googleUser(request, code, googleSource = null) {
  const selected = googleSource
    ? await googleConfigBySource(googleSource)
    : null;
  const googleConfig = selected?.config ?? await resolveWorkingGoogleOAuthConfig();
  if (!googleConfigIsUsable(googleConfig)) {
    throw oauthError(503, "Login Google belum dikonfigurasi.", "google_provider_unconfigured");
  }

  const { tokenResponse, tokenBody } = await exchangeGoogleCode(request, code, googleConfig);

  if (!tokenResponse.ok || !tokenBody.access_token) {
    throw oauthError(502, "Google token exchange gagal.", "google_token_exchange_failed", {
      providerError: typeof tokenBody.error === "string" ? tokenBody.error : null,
      providerErrorDescription: typeof tokenBody.error_description === "string"
        ? tokenBody.error_description.slice(0, 200)
        : null,
    });
  }
  const profileResponse = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${tokenBody.access_token}` },
    signal: AbortSignal.timeout(10_000),
  });
  const profile = await profileResponse.json().catch(() => ({}));
  const emailVerified = profile.email_verified === true || profile.email_verified === "true";
  if (profileResponse.ok && profile.sub && profile.email && emailVerified) {
    return {
      subject: String(profile.sub),
      email: normalizedEmail(profile.email),
      name: String(profile.name || profile.email.split("@")[0]).trim().slice(0, 200),
      avatarUrl: typeof profile.picture === "string" ? profile.picture.slice(0, 1000) : null,
      emailVerified: true,
    };
  }

  // Google normally returns userinfo. If that endpoint briefly fails,
  // validate the OpenID ID token through Google's tokeninfo endpoint instead.
  if (typeof tokenBody.id_token !== "string" || !tokenBody.id_token) {
    throw oauthError(401, "Profil Google tidak tervalidasi.", "google_profile_invalid", {
      providerStatus: profileResponse.status,
    });
  }
  const tokenInfoResponse = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tokenBody.id_token)}`,
    { signal: AbortSignal.timeout(10_000) },
  );
  const tokenInfo = await tokenInfoResponse.json().catch(() => ({}));
  const tokenAudience = String(tokenInfo.aud ?? "");
  const tokenEmailVerified = tokenInfo.email_verified === true || tokenInfo.email_verified === "true";
  if (
    !tokenInfoResponse.ok
      || tokenAudience !== googleConfig.clientId
      || !tokenInfo.sub
      || !tokenInfo.email
      || !tokenEmailVerified
  ) {
    throw oauthError(401, "Profil Google tidak tervalidasi.", "google_profile_invalid", {
      providerStatus: profileResponse.status,
      tokenInfoStatus: tokenInfoResponse.status,
    });
  }

  return {
    subject: String(tokenInfo.sub),
    email: normalizedEmail(tokenInfo.email),
    name: String(tokenInfo.name || tokenInfo.email.split("@")[0]).trim().slice(0, 200),
    avatarUrl: null,
    emailVerified: true,
  };
}

async function reconcileGoogleIdentityBinding(user, subject, dbQuery) {
  const legacyProvider = String(user?.oauth_provider ?? "").trim().toLowerCase();
  const legacySubject = String(user?.oauth_id ?? "").trim();
  if (legacyProvider !== "google" || !legacySubject || legacySubject === subject) return;

  // Google subjects are scoped to an OAuth client/project. When production
  // changes client IDs, the same verified Google email can receive a new
  // subject. Repair the legacy Google binding only for that already-Google
  // account; password/email accounts and cross-account identities still fail
  // closed in linkIdentity().
  const existing = await dbQuery(
    `select id, subject
       from public.portal_auth_identities
      where customer_id = $1 and lower(trim(provider)) = 'google'
      limit 1`,
    [user.id],
  );
  if (existing.rows[0]) {
    try {
      const updated = await dbQuery(
        `update public.portal_auth_identities
            set subject = $2, last_used_at = now()
          where id = $1 and subject = $3
          returning id`,
        [existing.rows[0].id, subject, existing.rows[0].subject],
      );
      if (!updated.rows[0]) {
        throw errorWithStatus(409, "Akun sudah memiliki identitas Google yang berbeda.");
      }
    } catch (error) {
      if (error?.code === "23505") {
        throw errorWithStatus(409, "Identitas Google sudah terhubung ke akun lain.");
      }
      throw error;
    }
  }
  await dbQuery(
    `update public.portal_customers
        set oauth_id = $2
      where id = $1
        and lower(trim(oauth_provider)) = 'google'
        and oauth_id = $3`,
    [user.id, subject, legacySubject],
  );
}

export async function googleResolveUser(profile, dbQuery = query, registrationIntent = null) {
  if (profile?.emailVerified !== true) {
    throw oauthError(401, "Profil Google tidak tervalidasi.", "google_profile_invalid");
  }
  const identity = await dbQuery(
    `select customer_id
       from public.portal_auth_identities
      where lower(trim(provider)) = 'google' and subject = $1
      limit 1`,
    [profile.subject],
  );
  let user = identity.rows[0]
    ? await findUserById(identity.rows[0].customer_id, dbQuery)
    : await findUserByEmail(profile.email, dbQuery);
  let identityLinked = false;
  if (identity.rows[0] && !user) {
    throw errorWithStatus(409, "Identitas Google terhubung ke akun yang tidak ditemukan.");
  }
  if (!user) {
    const intent = normalizeRegistrationIntent(registrationIntent ?? {});
    if (registrationIntent) validateRegistrationIntent(intent);
    const inserted = await dbQuery(
      `insert into public.portal_customers
        (name, email, password_hash, role, customer_type, company,
         oauth_provider, oauth_id, avatar_url, account_status)
       values ($1, $2, '', $3, $4, $5, 'google', $6, $7, 'active')
       on conflict do nothing
       returning id, name, email, phone, company, role, customer_type, account_status, auth_version,
                 oauth_provider, oauth_id`,
      [
        profile.name,
        profile.email,
        intent.role,
        intent.customerType,
        intent.company || null,
        profile.subject,
        profile.avatarUrl,
      ],
    );
    user = inserted.rows[0] ?? await findUserByEmail(profile.email, dbQuery);
    if (inserted.rows[0]) {
      await ensureInitialOnboardingProfile(
        user.id,
        {
          companyName: intent.company || null,
          fullName: profile.name,
          phone: null,
        },
        dbQuery,
      );
      if (intent.role === "vendor") {
        await ensureInitialVendorProfile(
          user.id,
          {
            companyName: intent.company || null,
            fullName: profile.name,
            phone: null,
            email: profile.email,
          },
          dbQuery,
        );
      }
    }
  } else {
    if (!identity.rows[0]) {
      await reconcileGoogleIdentityBinding(user, profile.subject, dbQuery);
    }
    await linkIdentity(user.id, "google", profile.subject, dbQuery);
    identityLinked = true;
    await dbQuery(
      `update public.portal_customers
          set avatar_url = coalesce($2, avatar_url),
              oauth_provider = case when oauth_provider is null then 'google' else oauth_provider end,
              oauth_id = case when oauth_id is null then $3 else oauth_id end
        where id = $1`,
      [user.id, profile.avatarUrl, profile.subject],
    );
  }
  if (!user) throw errorWithStatus(500, "Akun portal gagal disiapkan.");
  if (!identityLinked) {
    await linkIdentity(user.id, "google", profile.subject, dbQuery);
  }
  return findUserById(user.id, dbQuery);
}

export async function resolveGoogleLogin(profile, dbQuery = query, registrationIntent = null) {
  const user = await googleResolveUser(profile, dbQuery, registrationIntent);
  return loginUser(user);
}

export async function handleGoogleCallback(request, response, url) {
  const cookie = readCookie(request, "portal_oauth_state");
  let context = null;
  try {
    const [payload, signature] = cookie.split(".");
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const expected = signedOAuthState(
      decoded.state,
      decoded.returnTo,
      decoded.issuedAt,
      decoded.registration ?? null,
      decoded.googleSource ?? null,
    );
    if (
      !decoded.state || !decoded.returnTo ||
      !timingSafeEqualText(signature, expected) ||
      Date.now() - Number(decoded.issuedAt) > OAUTH_STATE_TTL_MS ||
      !timingSafeEqualText(String(url.searchParams.get("state") ?? ""), String(decoded.state))
    ) {
      throw new Error("invalid oauth state");
    }
    context = {
      returnTo: safeReturnTo(decoded.returnTo),
      registration: decoded.registration ?? null,
      googleSource: decoded.googleSource ?? null,
    };
  } catch {
    redirect(response, googleFailureTargetWithCode("/login", "google_state_invalid"), [clearOAuthStateCookie()]);
    return;
  }
  if (url.searchParams.get("error") || !url.searchParams.get("code")) {
    redirect(
      response,
      googleFailureTargetWithCode(
        context.returnTo,
        url.searchParams.get("error") === "access_denied"
          ? "google_access_denied"
          : "google_authorization_failed",
      ),
      [clearOAuthStateCookie()],
    );
    return;
  }
  try {
    const profile = await googleUser(request, url.searchParams.get("code"), context.googleSource);
    const user = await withTransaction(
      (dbQuery) => googleResolveUser(profile, dbQuery, context.registration),
    );
    const result = await loginUser(user);
    redirect(response, context.returnTo, [
      ...sessionCookies(result.token),
      clearOAuthStateCookie(),
    ]);
  } catch (error) {
    console.error("[customer-portal-api] Google OAuth callback failed", {
      code: error?.oauthCode ?? "google_account_or_database_failed",
      message: error?.message ?? String(error),
      providerError: error?.providerError ?? null,
      providerErrorDescription: error?.providerErrorDescription ?? null,
      providerStatus: error?.providerStatus ?? null,
      tokenInfoStatus: error?.tokenInfoStatus ?? null,
    });
    redirect(
      response,
      googleFailureTargetWithCode(
        context.returnTo,
        error?.oauthCode ?? "google_account_or_database_failed",
      ),
      [clearOAuthStateCookie()],
    );
  }
}