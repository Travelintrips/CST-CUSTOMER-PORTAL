import { isIsolatedTestAuthEnabled } from "./portal-security-contract.mjs";
import crypto from "node:crypto";

const COOKIE_NAME = "portal_session";
const HINT_COOKIE_NAME = "portal_session_hint";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

function encode(value) {
  return Buffer.from(value).toString("base64url");
}

function decode(value) {
  return Buffer.from(value, "base64url").toString("utf8");
}

function secret() {
  const value = process.env.SESSION_SECRET;
  if (!value) throw new Error("SESSION_SECRET is required by the Customer Portal API.");
  return value;
}

function isProduction() {
  return (
    process.env.REPLIT_DEPLOYMENT === "1" ||
    process.env.APP_ENV === "production" ||
    process.env.NODE_ENV === "production"
  );
}

function publicDevSingleLogin() {
  return process.env.APP_ENV === "development"
    && process.env.CUSTOMER_PORTAL_DEV_SINGLE_LOGIN === "true";
}

function devSecret() {
  return isIsolatedTestAuthEnabled() ? (process.env.DEV_PORTAL_SECRET ?? "") : "";
}

function hmacHex(value, key) {
  return crypto.createHmac("sha256", key).update(value).digest("hex");
}

function safeEqual(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function signJwtPart(value) {
  return crypto.createHmac("sha256", process.env.PORTAL_JWT_SECRET ?? secret())
    .update(value)
    .digest("base64url");
}

function encodeJson(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function decodeJson(value) {
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
}

function createDevPortalToken(user) {
  const payload = encodeJson({
    id: Number(user.id),
    email: user.email,
    role: user.role,
    exp: Date.now() + SESSION_TTL_SECONDS * 1000,
  });
  return `devportal.${payload}.${hmacHex(payload, devSecret())}`;
}

function createPortalJwt(user) {
  const header = encodeJson({ alg: "HS256", typ: "JWT" });
  const payload = encodeJson({
    sub: String(user.id),
    email: user.email,
    customerId: Number(user.id),
    role: user.role,
    av: Number(user.auth_version ?? 0),
    // Signed provenance: automatic invoice actions are permitted only after
    // the canonical Customer Portal Email OTP login, never an old/password/Google/WA session.
    am: user.authMethod === "email_otp" ? "email_otp" : null,
    iss: "cst-portal",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
  });
  return `${header}.${payload}.${signJwtPart(`${header}.${payload}`)}`;
}

export function createSession(user) {
  return isProduction() ? createPortalJwt(user) : createPortalJwt(user);
}

export function verifySession(token) {
  if (typeof token !== "string" || token.split(".").length !== 3) return null;
  if (token.startsWith("devportal.")) {
    // Reject legacy developer tokens when DEV is accessible without Nginx Basic Auth.
    if (isProduction() || publicDevSingleLogin() || !devSecret()) return null;
    const [, payload, signature] = token.split(".");
    if (!payload || !signature || !safeEqual(signature, hmacHex(payload, devSecret()))) return null;
    try {
      const data = decodeJson(payload);
      if (!Number.isInteger(Number(data.id)) || !data.email || !data.role) return null;
      if (!Number.isFinite(data.exp) || data.exp <= Date.now()) return null;
      return { id: Number(data.id), email: data.email, role: data.role, tokenFamily: "devportal" };
    } catch {
      return null;
    }
  }

  const [header, payload, signature] = token.split(".");
  if (!header || !payload || !signature) return null;
  if (!safeEqual(signature, signJwtPart(`${header}.${payload}`))) return null;
  try {
    const headerData = decodeJson(header);
    const data = decodeJson(payload);
    if (headerData.alg !== "HS256" || data.iss !== "cst-portal") return null;
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(data.customerId) || data.customerId <= 0 ||
        data.sub !== String(data.customerId) ||
        typeof data.email !== "string" || !data.email.trim() ||
        typeof data.role !== "string" || !data.role.trim()) return null;
    if (!Number.isSafeInteger(data.av) || data.av < 0) return null;
    if (!Number.isSafeInteger(data.iat) || !Number.isSafeInteger(data.exp) ||
        data.iat > now || data.exp <= now || data.exp <= data.iat ||
        data.exp - data.iat > SESSION_TTL_SECONDS) return null;
    return {
      id: Number(data.customerId),
      email: data.email,
      role: data.role,
      authVersion: Number(data.av ?? 0),
      authMethod: data.am === "email_otp" ? "email_otp" : null,
      tokenFamily: "portal-jwt",
    };
  } catch {
    return null;
  }
}

export function parseCookies(request) {
  const cookies = Object.create(null);
  for (const part of request.headers.cookie?.split(";") ?? []) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    try { cookies[key] = decodeURIComponent(part.slice(index + 1).trim()); } catch { /* ignore malformed cookie */ }
  }
  return cookies;
}

export function getSessionToken(request) {
  const cookies = parseCookies(request);
  if (cookies[COOKIE_NAME]) return cookies[COOKIE_NAME];

  const authorization = request.headers.authorization ?? "";
  return authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length).trim()
    : null;
}

export function getSession(request) {
  return verifySession(getSessionToken(request));
}

function cookieAttributes(maxAge) {
  return [
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    ...(isProduction() || publicDevSingleLogin() ? ["Secure"] : []),
    `Max-Age=${maxAge}`,
  ].join("; ");
}

export function sessionCookies(token) {
  const hintAttributes = [
    "Path=/",
    "SameSite=Lax",
    ...(isProduction() || publicDevSingleLogin() ? ["Secure"] : []),
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ].join("; ");
  return [
    `${COOKIE_NAME}=${encodeURIComponent(token)}; ${cookieAttributes(SESSION_TTL_SECONDS)}`,
    `${HINT_COOKIE_NAME}=1; ${hintAttributes}`,
  ];
}

export function clearSessionCookies() {
  const hintAttributes = [
    "Path=/",
    "SameSite=Lax",
    ...(isProduction() || publicDevSingleLogin() ? ["Secure"] : []),
    "Max-Age=0",
  ].join("; ");
  return [
    `${COOKIE_NAME}=; ${cookieAttributes(0)}`,
    `${HINT_COOKIE_NAME}=; ${hintAttributes}`,
  ];
}