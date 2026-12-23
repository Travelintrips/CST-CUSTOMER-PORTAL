import { handleLegacyCustomerData } from "./legacy-customer-data.mjs";
import { handleLegacyPurchaseMini } from "./legacy-purchase-mini.mjs";
import { matchLegacyPublicLink, handleLegacyPublicLink } from "./legacy-public-links.mjs";
import { isIsolatedTestAuthEnabled } from "./portal-security-contract.mjs";
import { tenantScopeSql } from "./tenant-scope.mjs";
import { createDistributedRateLimiter, trustedRateLimitPeer } from "./distributed-rate-limit.mjs";
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { serveStatic } from "./static-server.mjs";
import {
  checkDatabase,
  closeDatabase,
  databaseConnectionSource,
  databaseEnvironment,
  pool,
  query,
} from "./db.mjs";
import {
  clearSessionCookies,
  createSession,
  getSession,
  sessionCookies,
  verifySession,
} from "./session.mjs";
import { isPortalLoginMethodAllowed } from "./dev-admin-email-otp-policy.mjs";
import {
  handleAdminApprovals,
  handleAdminCompanyRequests,
  handleAdminCustomerStats,
  handleAdminCustomers,
  handleAdminNotifications,
  handleOnboardingComplete,
  handleDocumentUpload,
  handleKtpOcr,
  handleOnboardingStatus,
  handleOrganizationMutation,
  handleServiceOperations,
  handleVerification,
} from "./admin-portal.mjs";
import { checkStorageReadiness, signedDocumentUrl, signedPaymentProofUrl, uploadPaymentProof, uploadPublicAsset, uploadOrderDocument } from "./storage.mjs";
import { validCustomerDocumentPath } from "./document-upload-security.mjs";
import { resolveCustomerPortalFonnteToken } from "./fonnte-config.mjs";
import { handleMarketplaceRoute } from "./marketplace-service.mjs";
import { handleDevCustomerMarketplaceQuote } from "./customer-marketplace-rfq.mjs";
import { handleBizPortalActionBridge } from "./bizportal-action-bridge.mjs";
import { createLogisticPaylabsLink, getLogisticPaylabsState, handlePaylabsAdminRoute, handlePaylabsWebhook } from "./paylabs-service.mjs";
import { processMarketplaceWhatsAppQueue } from "./whatsapp-service.mjs";
import { startDevVendorWaStatusPoller, stopDevVendorWaStatusPoller } from "./dev-vendor-wa-status-poller.mjs";
import { startBackgroundLeadership, stopBackgroundLeadership } from "./background-leader.mjs";
import {
  getOperationalSummary,
  runOperationalHealthCheck,
  runPublicProductionProbe,
  runRecoveryDrill,
  startOperationalMonitoring,
  stopOperationalMonitoring,
} from "./operational-health.mjs";
import {
  handleAdminInvoices,
  handleAutomaticInvoiceRun,
  handleAdminPayments,
  handleCustomerInvoices,
  handleCustomerPayments,
} from "./billing-operations.mjs";
import { loadDevOriginalAccountingOwner } from "./dev-original-accounting-owner-loader.mjs";
import { isAutomaticInvoiceDevEnabled, isAutomaticInvoicePilotInvoice } from "./dev-auto-invoice-policy.mjs";
import { readDevAutoInvoiceStatus } from "./dev-auto-invoice-status.mjs";
import { isDevInvoiceScopedWriterRequested } from "./dev-customer-invoice-scoped-client.mjs";
import { readCstDevDbaApprovalReadiness } from "./dev-dba-approval-readiness.mjs";
import {
  mintPortalInvoiceChallenge, isDualSuperAdminProofRequired,
  verifyIndependentBizPortalSuperAdminProof,
} from "./dev-bizportal-invoice-attestation.mjs";
import {
  isInvoiceOwnerHandoffEnabled, createInvoiceOwnerHandoff,
  submitInvoiceOwnerHandoff, takeInvoiceOwnerHandoff,
  readInvoiceOwnerHandoffReview,isTrustedInvoiceOwnerHandoffPost,
} from "./dev-invoice-owner-handoff.mjs";
import {
  invoiceReviewSnapshotRequired,readInvoiceOwnerReviewSnapshot,
  invoiceOwnerReviewDigest,
} from "./dev-invoice-owner-review-snapshot.mjs";
import { handleFreightRoute } from "./freight-operations.mjs";
import { handleGoogleMapsRoute } from "./google-maps-service.mjs";
import {
  adminActualCosts,
  adminAssignTrucking,
  adminListTrucking,
  adminReviewTrucking,
  adminReviewTruckingPayment,
  adminTruckingDetail,
  customerApproveTrucking,
  customerCreateTruckingPaylabs,
  customerManualTruckingPayment,
  customerTruckingOrder,
  driverTruckingDetail,
  driverUpdateTrucking,
  driverUploadTruckingPod,
  initializeTruckingLifecycleByBookingNumber,
} from "./trucking-lifecycle.mjs";
import { handleToolRoute } from "./tool-operations.mjs";
import {
  handleCapabilities,
  handleEmailOtpRequest,
  handleEmailOtpVerify,
  handleForgotPassword,
  handlePasswordLogin,
  handleResetPasswordWithToken,
  handleSignup,
  handleGoogleCallback,
  handleGoogleStart,
  handleGoogleIdToken,
  handleWaLogin,
  handleWaOtpRequest,
  handleWaOtpVerify,
  handleWaRegister,
  handleWaTrustedLogin,
} from "./auth-providers.mjs";
import {
  handleAdminVendorRoutes,
  handleVendorInvitationRoute,
  handleVendorPortalRoutes,
} from "./vendor-portal.mjs";
import { handleAdminCatalog } from "./admin-catalog.mjs";
import { handleAdminFeatured } from "./admin-featured.mjs";
import { handleAdminVendorCatalog } from "./admin-vendor-catalog.mjs";
import { handleAdminLegacy, handlePortalContent } from "./admin-legacy.mjs";
import {
  handleAdminReply,
  handleChat,
  handleQuickOrder,
  handleQuickProductOrder,
  handleSession,
  handleSessionByOrder,
  handleUpload,
} from "./ai-agent.mjs";

const APP_ENV = process.env.APP_ENV ?? process.env.NODE_ENV ?? "development";
const IS_PRODUCTION = APP_ENV === "production" || process.env.NODE_ENV === "production";
// The public DEV website preserves its own DEV identity and data isolation
// while requiring normal browser authentication (no synthetic developer login).
const DEV_PUBLIC_SINGLE_LOGIN =
  APP_ENV === "development" && process.env.CUSTOMER_PORTAL_DEV_SINGLE_LOGIN === "true";
const PORT = Number(
  process.env.PORT
    ?? (IS_PRODUCTION ? "3000" : process.env.CUSTOMER_PORTAL_API_PORT ?? "18444"),
);
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MULTIPART_BODY_BYTES = 21 * 1024 * 1024; // 20 MiB upload + multipart envelope
const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const DEFAULT_PUBLIC_ASSET_ORIGIN = "https://xssrfshdrtdfupgqwfdw.supabase.co";
const PUBLIC_ASSET_URL_PREFIX = "/storage/v1/object/public/public-assets/";
const LEGACY_PORTAL_BUCKET_URL_PREFIX = "/storage/v1/object/public/portal-assets/";
const STARTUP_MAX_ATTEMPTS = Math.max(1, Number(process.env.PORTAL_STARTUP_MAX_ATTEMPTS ?? 8));
const STARTUP_RETRY_MS = Math.max(250, Number(process.env.PORTAL_STARTUP_RETRY_MS ?? 1500));
const DRAIN_DELAY_MS = Math.max(0, Number(process.env.PORTAL_DRAIN_DELAY_MS ?? 5000));
const SHUTDOWN_TIMEOUT_MS = Math.max(1000, Number(process.env.PORTAL_SHUTDOWN_TIMEOUT_MS ?? 25000));

let runtimeState = "starting";
let runtimeReadyAt = null;
let shutdownPromise = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sendJson(response, status, value, headers = {}) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(body);
}

function sendEmpty(response, status, headers = {}) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end();
}

function sendError(response, status, message) {
  sendJson(response, status, { message });
}

function publicAssetOrigin() {
  const configured = (
    IS_PRODUCTION
      ? process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL
      : process.env.SUPABASE_URL_DEV
        ?? process.env.VITE_SUPABASE_URL_DEV
        ?? process.env.SUPABASE_URL
        ?? process.env.VITE_SUPABASE_URL
  )?.trim();
  return (configured || DEFAULT_PUBLIC_ASSET_ORIGIN).replace(/\/+$/, "");
}

function canonicalPublicAssetUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();

  if (trimmed.startsWith("/api/storage/public-objects/portal-assets/")) {
    const objectKey = trimmed.slice("/api/storage/public-objects/".length);
    if (!objectKey || objectKey.split(/[?#]/, 1)[0].split("/").some((part) => part === "." || part === ".." || part.includes("\\"))) {
      return null;
    }
    return `${publicAssetOrigin()}/storage/v1/object/public/public-assets/${objectKey}`;
  }

  if (trimmed.startsWith("portal-assets/")) {
    const objectKey = trimmed.split(/[?#]/, 1)[0];
    if (objectKey.split("/").some((part) => part === "." || part === ".." || part.includes("\\"))) return null;
    return `${publicAssetOrigin()}/storage/v1/object/public/public-assets/${trimmed}`;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname.startsWith(LEGACY_PORTAL_BUCKET_URL_PREFIX)) {
      const objectKey = parsed.pathname.slice(LEGACY_PORTAL_BUCKET_URL_PREFIX.length);
      if (!objectKey || objectKey.split("/").some((part) => part === "." || part === ".." || part.includes("\\"))) return null;
      return `${publicAssetOrigin()}/storage/v1/object/public/public-assets/portal-assets/${objectKey}${parsed.search}${parsed.hash}`;
    }
    if (parsed.pathname.includes(PUBLIC_ASSET_URL_PREFIX)) return trimmed;
  } catch {
    return trimmed.startsWith("/") ? null : trimmed;
  }

  return trimmed;
}

function forwardedValue(request, name) {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value?.split(",")[0]?.trim();
}

function requestOrigin(request) {
  const protocol = forwardedValue(request, "x-forwarded-proto")
    ?? (IS_PRODUCTION ? "https" : "http");
  const host = forwardedValue(request, "x-forwarded-host")
    ?? request.headers.host
    ?? "localhost";
  return `${protocol}://${host}`;
}

function allowedOrigins(request) {
  const configured = (process.env.PORTAL_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  const sameOrigin = requestOrigin(request);
  if (IS_PRODUCTION) return new Set([...configured, sameOrigin]);

  const previewDomain = process.env.REPLIT_DEV_DOMAIN?.trim();
  if (previewDomain) {
    configured.push(`https://${previewDomain}`, `https://${previewDomain}:3000`);
  }
  configured.push(
    "http://localhost:5000",
    "http://127.0.0.1:5000",
    sameOrigin,
  );
  return new Set(configured);
}

function isAllowedOrigin(request, origin) {
  return Boolean(origin) && allowedOrigins(request).has(origin.replace(/\/+$/, ""));
}

function corsHeaders(request) {
  const origin = request.headers.origin;
  return origin && isAllowedOrigin(request, origin)
    ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Credentials": "true",
        Vary: "Origin",
      }
    : {};
}

function enforceRequestPolicy(request) {
  const origin = request.headers.origin;
  // One narrowly-scoped signed-OTP handoff from the Owner's BizPortal
  // device. This is never an Invoice issuance route or a cookie-authenticated
  // mutation. All other cross-site requests keep the original restrictions.
  const crossDeviceHandoff=isTrustedInvoiceOwnerHandoffPost(request);
  if (crossDeviceHandoff) return;
  if (origin && !isAllowedOrigin(request, origin)) {
    const error = new Error("Origin is not allowed.");
    error.statusCode = 403;
    throw error;
  }

  if ((!IS_PRODUCTION && !DEV_PUBLIC_SINGLE_LOGIN) || !MUTATION_METHODS.has(request.method ?? "")) return;

  const fetchSite = request.headers["sec-fetch-site"];
  if (fetchSite && !["same-origin", "none"].includes(fetchSite)) {
    const error = new Error("Cross-site mutation is not allowed.");
    error.statusCode = 403;
    throw error;
  }

  // Cookie-authenticated browser mutations must carry browser provenance.
  // This closes the gap where a request with a valid session cookie omitted
  // both Origin and Sec-Fetch-Site, while keeping Bearer/server-to-server
  // integrations and provider webhooks unaffected.
  const hasPortalSessionCookie = String(request.headers.cookie ?? "")
    .split(";")
    .some((part) => part.trim().startsWith("portal_session="));
  if (hasPortalSessionCookie && !origin && !fetchSite) {
    const error = new Error("Mutation request provenance is required.");
    error.statusCode = 403;
    throw error;
  }
}

async function readRawBody(request, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) {
      const error = new Error("Request body is too large.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

async function readJson(request) {
  const chunks = [];
  let length = 0;

  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) {
      const error = new Error("Request body is too large.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }

  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.statusCode = 400;
    throw error;
  }
}

async function readMultipartForm(request) {
  const contentType = request.headers["content-type"];
  if (!contentType?.startsWith("multipart/form-data")) {
    const error = new Error("Request harus menggunakan multipart/form-data.");
    error.statusCode = 400;
    throw error;
  }
  const rawBody = await readRawBody(request, MAX_MULTIPART_BODY_BYTES);
  try {
    const form = await new Request("http://portal.local/upload", {
      method: "POST",
      headers: { "content-type": contentType },
      body: rawBody,
    }).formData();
    return {
      file: form.get("file"),
      docType: form.get("docType") ?? form.get("documentType"),
      remarks: form.get("remarks"),
      paymentReference: form.get("paymentReference"),
    };
  } catch {
    const error = new Error("Multipart document request tidak valid.");
    error.statusCode = 400;
    throw error;
  }
}

function safeReturnTo(value) {
  if (typeof value !== "string") return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  return value;
}

function normalizeUser(row) {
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

async function findPortalUser(id) {
  const result = await query(
    `select id, name, email, phone, company, role, customer_type, account_status, auth_version, avatar_url, created_at
       from public.portal_customers
      where id = $1
      limit 1`,
    [id],
  );
  return result.rows[0] ?? null;
}

async function resolveSessionUser(session) {
  if (!session) return null;
  const user = await findPortalUser(session.id);
  if (!user || !["active", null, undefined].includes(user.account_status)) return null;
  // A signature alone does not prove the account or privileges are still current.
  if (
    String(session.email ?? "").trim().toLowerCase() !== String(user.email ?? "").trim().toLowerCase()
    || String(session.role ?? "") !== String(user.role ?? "")
    || Number(session.authVersion ?? 0) !== Number(user.auth_version ?? 0)
  ) return null;
  return user;
}

async function requireUser(request, response) {
  const session = getSession(request);
  if (!session) {
    sendError(response, 401, "Authentication required.");
    return null;
  }
  const user = await resolveSessionUser(session);
  if (!user) {
    sendError(response, 401, "Session is no longer valid.");
    return null;
  }
  // Enforce the same OTP-only Admin policy on every authenticated API request.
  // A previously issued password/Google/WA/legacy Admin session cannot retain
  // access when the DEV OTP-only flag is enabled; the method is signed JWT data.
  if (!isPortalLoginMethodAllowed(user, session.authMethod ?? null)) {
    sendError(response, 401, "Admin session requires a fresh Email OTP login.");
    return null;
  }
  // authMethod is a signed JWT claim, not a browser field or database input.
  user.authMethod = session.authMethod ?? null;
  return user;
}

async function requireAdmin(request, response) {
  const user = await requireUser(request, response);
  if (!user) return null;
  if (user.role !== "admin") {
    sendError(response, 403, "Admin authorization required.");
    return null;
  }
  return user;
}

function authResponse(user, token) {
  return {
    token,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone ?? null,
      company: user.company ?? null,
      role: user.role,
      customerType: user.customer_type ?? null,
    },
  };
}

async function bootstrapResponse(user, requestedReturnTo, customerContext) {
  const [profileResult, approvalResult, vendorResult] = await Promise.all([
    query(
      `select profile_status, verification_status, company_address, ktp_address
         from public.portal_customer_profiles
        where customer_id = $1
        order by updated_at desc nulls last, id desc
        limit 1`,
      [user.id],
    ),
    query(
      `select status, account_type
         from public.onboarding_approvals
        where customer_id = $1
        order by created_at desc, id desc
        limit 1`,
      [user.id],
    ),
    user.role === "vendor"
      ? query(
          `select vp.verification_status, vp.full_address, vp.nib, vp.service_type, vp.legality_doc_url,
                  vp.supplier_id,
                  coalesce(s.is_active, false) as supplier_active,
                  coalesce(s.is_verified, false) as supplier_verified,
                  s.registration_status as supplier_registration_status
             from public.vendor_profiles vp
             left join public.suppliers s on s.id = vp.supplier_id
            where vp.customer_id = $1
            order by vp.updated_at desc nulls last, vp.id desc
            limit 1`,
          [user.id],
        )
      : Promise.resolve({ rows: [] }),
  ]);

  const profile = profileResult.rows[0] ?? null;
  const approval = approvalResult.rows[0] ?? null;
  const vendorProfile = user.role === "vendor" ? vendorResult.rows[0] ?? null : null;
  const hasVendorProfile = Boolean(vendorProfile);
  const customerExisting =
    user.role === "customer"
    && user.account_status === "active"
    && Boolean(user.created_at)
    && new Date(user.created_at).getTime() < Date.parse("2026-10-07T00:00:00Z");
  const vendorExisting =
    user.role === "vendor"
    && hasVendorProfile
    && vendorProfile?.supplier_active === true
    && vendorProfile?.supplier_verified === true
    && String(vendorProfile?.supplier_registration_status ?? "").toLowerCase() === "approved";
  const vendorApprovalStatus = user.role === "vendor"
    ? vendorProfile?.verification_status
      ?? (approval?.status === "approved" ? "verified" : approval?.status ?? "pending")
    : null;

  const profileStatus = profile?.profile_status ?? null;
  const approvalStatus = approval?.status ?? null;
  const organizationBlocked = ["company_pending", "company_unresolved", "legacy_unresolved"]
    .includes(customerContext?.status);

  const isAdmin = user.role === "admin";
  const profileKtpAddress = String(profile?.ktp_address ?? "").trim();
  const profileCompanyAddress = String(profile?.company_address ?? "").trim();
  const customerProfileComplete =
    user.role !== "customer"
    || (
      Boolean(profile)
      && profileKtpAddress.length >= 10
      && (user.customer_type !== "company" || profileCompanyAddress.length >= 10)
    );
  const vendorProfileComplete =
    user.role !== "vendor"
    || (
      Boolean(profile)
      && Boolean(vendorProfile)
      && profileKtpAddress.length >= 10
      && profileCompanyAddress.length >= 10
      && String(vendorProfile?.full_address ?? "").trim().length >= 10
      && (
        vendorExisting
        || (
          String(vendorProfile?.nib ?? "").trim().length > 0
          && String(vendorProfile?.service_type ?? "").trim().length > 0
          && String(vendorProfile?.legality_doc_url ?? "").trim().length > 0
        )
      )
    );
  const needsInitialOnboarding =
    profileStatus === "incomplete"
    || (user.role === "customer" && !customerProfileComplete)
    || (user.role === "vendor" && !vendorProfileComplete)
    || (
      ["driver", "employee"].includes(user.role)
      && !profile
      && approvalStatus == null
    );

  const effectiveApprovalStatus =
    vendorExisting && user.role === "vendor"
      ? null
      : approvalStatus;
  const rejected =
    profileStatus === "rejected"
    || effectiveApprovalStatus === "rejected"
    || (!vendorExisting && vendorApprovalStatus === "rejected");
  const pending =
    profileStatus === "pending"
    || effectiveApprovalStatus === "pending"
    || customerContext?.status === "company_pending"
    || (
      user.role === "vendor"
      && hasVendorProfile
      && !vendorExisting
      && vendorApprovalStatus
      && !["verified", "approved"].includes(String(vendorApprovalStatus).toLowerCase())
      && !needsInitialOnboarding
    );

  const onboardingComplete = isAdmin
    || (
      !needsInitialOnboarding
      && !pending
      && !rejected
      && !organizationBlocked
      && (
        profileStatus === "active"
        || approvalStatus === "approved"
        || vendorApprovalStatus === "verified"
      )
    );

  const onboardingStatus = isAdmin
    ? "active"
    : needsInitialOnboarding
      ? "incomplete"
      : rejected
        ? "rejected"
        : pending
          ? "pending"
          : onboardingComplete
            ? "active"
            : user.account_status ?? "incomplete";

  const defaultDestination = isAdmin
    ? "/admin"
    : user.role === "vendor"
      ? "/vendor-dashboard"
      : "/dashboard";

  let allowedDestination = "/onboarding";
  if (rejected || pending) {
    allowedDestination = "/pending-approval";
  } else if (onboardingComplete) {
    allowedDestination = safeReturnTo(requestedReturnTo) ?? defaultDestination;
  }

  return {
    authenticated: true,
    user: normalizeUser(user),
    role: user.role,
    onboardingComplete,
    onboardingStatus,
    customerType: user.customer_type ?? null,
    customerContext: customerContext ?? {
      status: onboardingStatus,
      companyId: null,
      company: user.company ? { name: user.company } : null,
      activeMemberships: [],
      pendingRequest: null,
    },
    vendorApprovalStatus,
    vendorExisting,
    customerExisting,
    profileCompletion: {
      ktpAddress: profileKtpAddress || null,
      companyAddress: profileCompanyAddress || null,
      hasKtpAddress: profileKtpAddress.length >= 10,
      hasCompanyAddress: profileCompanyAddress.length >= 10,
      needsCustomerType: user.role === "customer" && !["individual", "company"].includes(String(user.customer_type ?? "").toLowerCase()),
    },
    allowedDestination,
    safeReturnTo: safeReturnTo(requestedReturnTo),
  };
}

async function handleAdminChatbot(request, response) {
  if (request.method === "GET") {
    const [setting, sessions, messages, knowledge] = await Promise.all([
      query("select value from public.ai_agent_settings where key = 'system_prompt' limit 1"),
      query("select count(*)::int as count from public.ai_chat_sessions"),
      query("select count(*)::int as count from public.ai_chat_messages"),
      query("select count(*)::int as count from public.chatbot_knowledge_base where is_active = true"),
    ]);
    sendJson(response, 200, {
      systemPrompt: setting.rows[0]?.value ?? "",
      stats: {
        providerConfigured: Boolean(process.env.OPENAI_API_KEY),
        model: process.env.OPENAI_MODEL || "gpt-4o-mini",
        sessions: sessions.rows[0]?.count ?? 0,
        messages: messages.rows[0]?.count ?? 0,
        knowledge: knowledge.rows[0]?.count ?? 0,
      },
    });
    return;
  }
  if (request.method === "PATCH") {
    const body = await readJson(request);
    const systemPrompt = typeof body.systemPrompt === "string" ? body.systemPrompt.trim() : "";
    if (!systemPrompt || systemPrompt.length > 12000) {
      sendError(response, 400, "System prompt wajib diisi dan maksimal 12.000 karakter.");
      return;
    }
    await query(
      `insert into public.ai_agent_settings (key, value)
       values ('system_prompt', $1)
       on conflict (key) do update set value = excluded.value`,
      [systemPrompt],
    );
    sendJson(response, 200, { success: true });
    return;
  }
  sendError(response, 405, "Method not allowed.");
}

async function handleAdminFonnteStatus(response) {
  const token = await resolveCustomerPortalFonnteToken();
  if (!token) {
    sendJson(response, 200, {
      configured: false, connected: false, device: null, name: null, package: null,
      quota: null, messages: null, expired: null, reason: "CUSTOMER_PORTAL_FONNTE_TOKEN belum dikonfigurasi.",
      checkedAt: new Date().toISOString(),
    });
    return;
  }
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    let upstream;
    try {
      upstream = await fetch("https://api.fonnte.com/device", {
        method: "POST",
        headers: { Authorization: token, Accept: "application/json" },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
    const payload = await upstream.json().catch(() => ({}));
    const ok = upstream.ok && payload?.status === true;
    sendJson(response, ok ? 200 : 502, {
      configured: true,
      connected: ok && String(payload.device_status ?? "").toLowerCase() === "connect",
      device: ok ? payload.device ?? null : null,
      name: ok ? payload.name ?? null : null,
      package: ok ? payload.package ?? null : null,
      quota: ok ? payload.quota ?? null : null,
      messages: ok && Number.isFinite(Number(payload.messages)) ? Number(payload.messages) : null,
      expired: ok ? payload.expired ?? null : null,
      reason: ok ? null : String(payload?.reason ?? "Fonnte tidak dapat dihubungi."),
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    sendJson(response, 502, {
      configured: true, connected: false, device: null, name: null, package: null,
      quota: null, messages: null, expired: null,
      reason: error?.name === "AbortError" ? "Permintaan ke Fonnte timeout." : "Fonnte tidak dapat dihubungi.",
      checkedAt: new Date().toISOString(),
    });
  }
}

async function handleHealth(response) {
  sendJson(response, 200, {
    status: runtimeState === "draining" ? "draining" : "ok",
    service: "customer-portal-api",
    appEnv: APP_ENV,
    runtimeState,
    readyAt: runtimeReadyAt,
    databaseEnvironment,
    databaseConnectionSource,
    releaseId: process.env.PORTAL_RELEASE_ID ?? "local-development",
  });
}

async function handleReadiness(response) {
  if (runtimeState !== "ready") {
    sendJson(response, 503, {
      status: "not_ready",
      service: "customer-portal",
      appEnv: APP_ENV,
      runtimeState,
      databaseEnvironment,
      storage: "unknown",
      storageReason: runtimeState === "draining" ? "runtime_draining" : "runtime_starting",
      releaseId: process.env.PORTAL_RELEASE_ID ?? "local-development",
    });
    return;
  }

  try {
    await checkDatabase();
  } catch {
    sendJson(response, 503, {
      status: "not_ready",
      service: "customer-portal",
      appEnv: APP_ENV,
      database: "unavailable",
      databaseEnvironment,
      storage: "unavailable",
      storageReason: "database_unavailable",
    });
    return;
  }

  try {
    const storage = await checkStorageReadiness();
    sendJson(response, 200, {
      status: "ready",
      service: "customer-portal",
      appEnv: APP_ENV,
      runtimeState,
      readyAt: runtimeReadyAt,
      releaseId: process.env.PORTAL_RELEASE_ID ?? "local-development",
      database: "connected",
      databaseEnvironment,
      storage: storage.private ? "private" : "unavailable",
      storageBucket: storage.bucket,
    });
  } catch (error) {
    // Authentication, marketplace browsing, and other database-backed APIs do
    // not depend on document storage. Keep the core portal ready and surface
    // storage degradation separately so one optional dependency cannot take
    // every login method offline.
    sendJson(response, 200, {
      status: "ready",
      service: "customer-portal",
      appEnv: APP_ENV,
      runtimeState,
      readyAt: runtimeReadyAt,
      releaseId: process.env.PORTAL_RELEASE_ID ?? "local-development",
      database: "connected",
      databaseEnvironment,
      storage: "unavailable",
      storageDegraded: true,
      storageReason: error?.code ?? "storage_unavailable",
    });
  }
}

async function handleDevLogin(request, response) {
  if (!isIsolatedTestAuthEnabled()) {
    sendError(response, 404, "Development login is disabled in production.");
    return;
  }

  const body = await readJson(request);
  const role = body.role;
  if (!["customer", "admin", "vendor"].includes(role)) {
    sendError(response, 400, "Unsupported development role.");
    return;
  }

  const devRole = role;
  const devEmail = `dev-${devRole}@dev.local`;
  const devName = `Dev ${devRole.charAt(0).toUpperCase()}${devRole.slice(1)}`;
  let result = await query(
    `select id, name, email, phone, company, role, customer_type, account_status
       from public.portal_customers
      where email = $1
        and account_status not in ('suspended', 'blocked', 'deleted')
      limit 1`,
    [devEmail],
  );
  if (!result.rows[0]) {
    result = await query(
      `insert into public.portal_customers (name, email, password_hash, role)
       values ($1, $2, $3, $4)
       returning id, name, email, phone, company, role, customer_type, account_status`,
      [devName, devEmail, "", devRole],
    );
  }
  const user = result.rows[0];
  if (!user) {
    sendError(response, 404, `No development ${role} account is available.`);
    return;
  }

  const token = createSession(user);
  sendJson(response, 200, {
    token,
    profile: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    },
  }, { "Set-Cookie": sessionCookies(token) });
}

async function handleSetCookie(request, response) {
  const authorization = request.headers.authorization ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  const session = verifySession(token);
  if (!await resolveSessionUser(session)) {
    sendError(response, 401, "Invalid session token.");
    return;
  }
  // A signed historical Admin token must not be reissued as a cookie when
  // DEV now requires Email OTP. Keep customer/vendor sessions unchanged.
  if (!isPortalLoginMethodAllowed(session, session.authMethod ?? null)) {
    sendError(response, 401, "Admin session requires Email OTP login.");
    return;
  }
  sendEmpty(response, 204, { "Set-Cookie": sessionCookies(token) });
}

async function handleAuthMe(request, response) {
  const user = await requireUser(request, response);
  if (!user) return;
  const [services, profile] = await Promise.all([
    query(
      `select service_id
         from public.portal_customer_services
        where customer_id = $1
        order by service_id`,
      [user.id],
    ),
    query(
      `select company_name, company_address, ktp_address, additional_notes
         from public.portal_customer_profiles
        where customer_id = $1
        order by updated_at desc nulls last, id desc
        limit 1`,
      [user.id],
    ),
  ]);
  const latestProfile = profile.rows[0] ?? null;
  const legacyNotes = parseJson(latestProfile?.additional_notes, {});
  const legacyOcrAddress = typeof legacyNotes?.ocrData?.address === "string"
    ? legacyNotes.ocrData.address.trim()
    : "";
  const resolvedKtpAddress = latestProfile?.ktp_address ?? (legacyOcrAddress || null);
  sendJson(response, 200, {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone ?? null,
    company: latestProfile?.company_name ?? user.company ?? null,
    address: resolvedKtpAddress,
    ktpAddress: resolvedKtpAddress,
    companyAddress: latestProfile?.company_address ?? null,
    avatarUrl: canonicalPublicAssetUrl(user.avatar_url) ?? user.avatar_url ?? null,
    role: user.role,
    customerType: user.customer_type ?? null,
    serviceIds: services.rows.map((row) => Number(row.service_id)),
    createdAt: user.created_at ?? null,
  });
}

async function handlePortalProfileUpdate(request, response) {
  const user = await requireUser(request, response);
  if (!user) return;
  if (request.method !== "PUT") {
    sendError(response, 405, "Method tidak didukung.");
    return;
  }
  const body = await readJson(request);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const company = typeof body.company === "string" ? body.company.trim() : "";
  const phone = typeof body.phone === "string" ? body.phone.trim() : "";
  const ktpAddress = typeof body.ktpAddress === "string"
    ? body.ktpAddress.trim()
    : typeof body.address === "string"
      ? body.address.trim()
      : "";
  const companyAddress = typeof body.companyAddress === "string" ? body.companyAddress.trim() : "";

  if (!name || name.length < 3) {
    sendError(response, 400, "Nama kontak wajib diisi.");
    return;
  }

  if (!ktpAddress || ktpAddress.length < 10) {
    sendError(response, 400, "Alamat sesuai KTP wajib diisi.");
    return;
  }
  if (user.customer_type === "company" && (!companyAddress || companyAddress.length < 10)) {
    sendError(response, 400, "Alamat perusahaan wajib diisi.");
    return;
  }

  await query(
    `update public.portal_customers
        set name = $1,
            company = nullif($2, ''),
            phone = nullif($3, '')
      where id = $4`,
    [name, company, phone, user.id],
  );

  const existing = await query(
    `select id
       from public.portal_customer_profiles
      where customer_id = $1
      order by updated_at desc nulls last, id desc
      limit 1`,
    [user.id],
  );
  if (existing.rows[0]) {
    await query(
      `update public.portal_customer_profiles
          set company_name = nullif($1, ''),
              company_address = nullif($2, ''),
              ktp_address = nullif($3, ''),
              pic_name = $4,
              pic_whatsapp = nullif($5, ''),
              updated_at = now()
        where id = $6`,
      [company, companyAddress, ktpAddress, name, phone, existing.rows[0].id],
    );
  } else {
    await query(
      `insert into public.portal_customer_profiles
        (customer_id, company_name, company_address, ktp_address, pic_name, pic_whatsapp, profile_status, updated_at)
       values ($1, nullif($2, ''), nullif($3, ''), nullif($4, ''), $5, nullif($6, ''), 'active', now())`,
      [user.id, company, companyAddress, ktpAddress, name, phone],
    );
  }

  await handleAuthMe(request, response);
}

async function handlePortalAvatarUpload(request, response) {
  const user = await requireUser(request, response);
  if (!user) return;
  if (request.method !== "POST") {
    sendError(response, 405, "Method tidak didukung.");
    return;
  }
  const form = await readMultipartForm(request);
  const uploaded = await uploadPublicAsset({
    prefix: `portal-avatars/customer-${Number(user.id)}`,
    file: form.file,
  });
  await query(
    `update public.portal_customers
        set avatar_url = $1
      where id = $2`,
    [uploaded.url, user.id],
  );
  sendJson(response, 200, { avatarUrl: uploaded.url });
}

async function handleBootstrap(request, response, url) {
  const user = await requireUser(request, response);
  if (!user) return;
  const customerContext = await getPortalOrganizationContext(user);
  sendJson(response, 200, await bootstrapResponse(user, url.searchParams.get("returnTo"), customerContext));
}

async function getAccessibleCompanyIds(user, db = query, lock = false) {
  const result = await db(
    `select company_id
       from public.portal_company_members
      where portal_customer_id = $1
        and is_active = true
      ${lock ? "order by company_id for share" : ""}`,
    [user.id],
  );
  return result.rows
    .map((row) => Number(row.company_id))
    .filter((companyId) => Number.isInteger(companyId));
}

function portalOwnerPredicate(alias, emailColumn) {
  return tenantScopeSql({ alias, emails: [emailColumn] });
}

async function getPortalOrganizationContext(user) {
  const [membershipResult, requestResult] = await Promise.all([
    query(
      `select m.company_id, m.buyer_role, m.department, m.cost_center,
              m.approval_level, m.spending_limit,
              c.name, c.legal_name, c.company_name, c.code, c.company_code
         from public.portal_company_members m
         join public.companies c on c.id = m.company_id
        where m.portal_customer_id = $1
          and m.is_active = true
        order by m.created_at desc`,
      [user.id],
    ),
    query(
      `select requested_company_name, requested_registration_number, status,
              matched_company_id, created_at
         from public.portal_company_requests
        where portal_customer_id = $1
          and status in ('pending', 'submitted', 'in_review')
        order by created_at desc
        limit 1`,
      [user.id],
    ),
  ]);

  const membership = membershipResult.rows[0] ?? null;
  const pendingRequest = requestResult.rows[0] ?? null;
  const customerType = user.customer_type === "company" ? "company" : "individual";
  const company = membership
    ? {
        id: Number(membership.company_id),
        name: membership.company_name ?? membership.legal_name ?? membership.name,
        code: membership.company_code ?? membership.code ?? null,
      }
    : null;
  const status = membership
    ? "company_mapped"
    : pendingRequest
      ? "company_pending"
      : customerType === "individual"
        ? "individual"
        : "company_unresolved";

  return {
    status,
    customerType,
    companyId: company?.id ?? null,
    company,
    activeMemberships: membershipResult.rows.map((row) => ({
      companyId: Number(row.company_id),
      buyerRole: row.buyer_role,
      department: row.department ?? null,
      costCenter: row.cost_center ?? null,
      approvalLevel: row.approval_level ?? null,
      spendingLimit: row.spending_limit ?? null,
    })),
    pendingRequest: pendingRequest
      ? {
          requestedCompanyName: pendingRequest.requested_company_name,
          requestedRegistrationNumber: pendingRequest.requested_registration_number ?? null,
          status: pendingRequest.status,
          matchedCompanyId: pendingRequest.matched_company_id ?? null,
          createdAt: pendingRequest.created_at,
        }
      : null,
  };
}

async function handleOrganization(request, response) {
  const user = await requireUser(request, response);
  if (!user) return;
  sendJson(response, 200, await getPortalOrganizationContext(user));
}

async function handleOrganizationCompanies(request, response, url) {
  const user = await requireUser(request, response);
  if (!user) return;
  const search = (url.searchParams.get("search") ?? "").trim();
  const result = await query(
    `select id, coalesce(company_name, legal_name, name) as name,
            coalesce(company_code, code) as code
       from public.companies
      where coalesce(is_active, true) = true
        and ($1 = '' or coalesce(company_name, legal_name, name) ilike '%' || $1 || '%'
             or coalesce(company_code, code) ilike '%' || $1 || '%')
      order by coalesce(company_name, legal_name, name)
      limit 50`,
    [search],
  );
  sendJson(response, 200, result.rows.map((row) => ({
    id: Number(row.id),
    name: row.name,
    code: row.code ?? null,
  })));
}

async function handlePortalOrderFeed(request, response) {
  const user = await requireUser(request, response);
  if (!user) return;
  const companyIds = await getAccessibleCompanyIds(user);
  const params = [user.id, user.email, companyIds];
  const [crmResult, logisticResult, productResult, rfqResult, truckingResult, airFreightResult, oceanFreightResult] = await Promise.all([
    query(
      `select o.id, coalesce(o.id::text, '') as doc_number, o.status,
              coalesce(o.grand_total, o.total_amount, o.total, 0) as grand_total,
              o.created_at
         from public.orders o
        where ${tenantScopeSql({alias:"o",owner:null,emails:["customer_email","email"],customerParam:3,emailParam:1,companyParam:2})}
        order by o.created_at desc
        limit 100`,
      [user.email, companyIds, user.id],
    ),
    query(
      `select l.id, l.order_number, l.status, l.grand_total, l.created_at,
              l.shipment_type, l.origin, l.destination
         from public.logistic_orders l
        where ${portalOwnerPredicate("l", "email")}
        order by l.created_at desc
        limit 100`,
      params,
    ),
    query(
      `select p.id, p.order_number, p.status, p.grand_total, p.created_at,
              p.tracking_token
         from public.portal_product_orders p
        where ${portalOwnerPredicate("p", "email")}
        order by p.created_at desc
        limit 100`,
      params,
    ),
    query(
      `select r.id as rfq_id, r.rfq_number, r.status as rfq_status,
              r.approval_status, r.created_at
         from public.mkt_rfqs r
        where ${portalOwnerPredicate("r", "buyer_email")}
        order by r.created_at desc
        limit 100`,
      params,
    ),
    query(
      `select t.id,t.booking_number,t.status,t.created_at,t.vehicle_name,
              t.alamat_pickup,t.alamat_delivery,
              coalesce(t.final_price,t.estimasi_total,0) as grand_total
         from public.trucking_booking_requests t
        where ${tenantScopeSql({alias:"t",legacyOwner:"customer_id",companyParam:2})}
        order by t.created_at desc
        limit 100`,
      [user.id, companyIds],
    ),
    query(
      `select a.id,a.order_number,a.status,a.tracking_status,a.created_at,
              a.origin_airport,a.destination_airport,
              coalesce(a.grand_total,a.final_price_idr,a.estimated_price_idr,0) as grand_total
         from public.air_freight_orders a
        where ${tenantScopeSql({alias:"a",legacyOwner:"customer_id",emails:["customer_email"]})}
        order by a.created_at desc
        limit 100`,
      params,
    ),
    query(
      `select o.id,o.order_number,o.status,o.tracking_status,o.created_at,
              o.origin_port,o.destination_port,
              coalesce(o.grand_total,o.final_price_idr,o.estimated_price_idr,0) as grand_total
         from public.ocean_freight_orders o
        where ${tenantScopeSql({alias:"o",legacyOwner:"customer_id",emails:["customer_email"]})}
        order by o.created_at desc
        limit 100`,
      params,
    ),
  ]);

  sendJson(response, 200, {
    crmOrders: crmResult.rows.map((row) => ({
      id: Number(row.id),
      docNumber: row.doc_number,
      status: row.status,
      grandTotal: Number(row.grand_total ?? 0),
      createdAt: row.created_at,
    })),
    logisticOrders: logisticResult.rows.map((row) => ({
      id: Number(row.id),
      orderNumber: row.order_number,
      status: row.status,
      grandTotal: Number(row.grand_total ?? 0),
      createdAt: row.created_at,
      shipmentType: row.shipment_type ?? null,
      origin: row.origin ?? null,
      destination: row.destination ?? null,
    })),
    productOrders: productResult.rows.map((row) => ({
      id: Number(row.id),
      orderNumber: row.order_number,
      status: row.status,
      grandTotal: Number(row.grand_total ?? 0),
      createdAt: row.created_at,
      trackingToken: row.tracking_token ?? null,
    })),
    marketplaceRfqs: rfqResult.rows.map((row) => ({
      rfqId: Number(row.rfq_id),
      rfqNumber: row.rfq_number,
      rfqStatus: row.rfq_status,
      approvalStatus: row.approval_status,
      createdAt: row.created_at,
    })),
    truckingOrders: truckingResult.rows.map((row) => ({
      id: Number(row.id),
      bookingNumber: row.booking_number,
      status: row.status,
      grandTotal: Number(row.grand_total ?? 0),
      createdAt: row.created_at,
      vehicleName: row.vehicle_name,
      pickup: row.alamat_pickup,
      delivery: row.alamat_delivery,
    })),
    airFreightOrders: airFreightResult.rows.map((row) => ({
      id: Number(row.id),
      orderNumber: row.order_number,
      status: row.status,
      trackingStatus: row.tracking_status,
      grandTotal: Number(row.grand_total ?? 0),
      createdAt: row.created_at,
      origin: row.origin_airport,
      destination: row.destination_airport,
    })),
    oceanFreightOrders: oceanFreightResult.rows.map((row) => ({
      id: Number(row.id),
      orderNumber: row.order_number,
      status: row.status,
      trackingStatus: row.tracking_status,
      grandTotal: Number(row.grand_total ?? 0),
      createdAt: row.created_at,
      origin: row.origin_port,
      destination: row.destination_port,
    })),
  });
}

function mapPortalOrder(row) {
  return {
    id: Number(row.id),
    docNumber: row.doc_number ?? String(row.id),
    status: row.status,
    grandTotal: Number(row.grand_total ?? 0),
    createdAt: row.created_at,
    items: row.items ?? row.line_items ?? null,
  };
}

function mapPortalLogisticOrder(row) {
  return {
    id: Number(row.id),
    orderNumber: row.order_number,
    status: row.status,
    grandTotal: Number(row.grand_total ?? 0),
    createdAt: row.created_at,
    shipmentType: row.shipment_type ?? "",
    origin: row.origin ?? "",
    destination: row.destination ?? "",
  };
}

function mapPortalProductOrder(row) {
  return {
    id: Number(row.id),
    orderNumber: row.order_number,
    status: row.status,
    grandTotal: Number(row.grand_total ?? 0),
    createdAt: row.created_at,
    trackingToken: row.tracking_token ?? null,
  };
}

function mapPortalServiceOrder(row) {
  return {
    id: Number(row.id),
    orderNumber: row.request_number,
    serviceType: row.trade_type ?? row.request_type ?? "service-request",
    status: row.status,
    grandTotal: Number(row.total_quoted_price ?? row.total_estimated_price ?? 0),
    createdAt: row.created_at,
    subtitle: row.package_name_snapshot ?? row.request_type ?? "Service request",
  };
}

async function handleCreateProductOrder(request, response) {
  const user = await requireUser(request, response);
  if (!user) return;
  const body = await readJson(request);
  const items = Array.isArray(body.items) ? body.items : [];
  const customerName = String(body.customerName ?? "").trim();
  const phone = String(body.phone ?? "").trim();
  const shippingAddress = String(body.shippingAddress ?? "").trim();
  const idempotencyKey = String(body.idempotencyKey ?? "").trim();
  if (!customerName || !phone || items.length === 0 || !idempotencyKey) {
    sendError(response, 400, "Data pesanan produk belum lengkap.");
    return;
  }
  const productIds = [...new Set(items.map((item) => Number(item?.productId)).filter(Number.isInteger))];
  if (productIds.length !== items.length) {
    sendError(response, 400, "Item produk tidak valid.");
    return;
  }
  const products = await query(
    `select id, name, price, unit, weight_kg, length_cm, width_cm, height_cm, goods_type
       from public.products where is_active = true and id = any($1::int[])`,
    [productIds],
  );
  const productMap = new Map(products.rows.map((row) => [Number(row.id), row]));
  if (productMap.size !== productIds.length) {
    sendError(response, 400, "Satu atau lebih produk tidak tersedia.");
    return;
  }
  const canonicalItems = items.map((item) => {
    const product = productMap.get(Number(item.productId));
    const qty = Number(item.qty);
    if (!Number.isInteger(qty) || qty <= 0 || qty > 100000) throw Object.assign(new Error("Jumlah produk tidak valid."), { statusCode: 400 });
    const unitPrice = Number(product.price ?? 0);
    return { product, qty, unitPrice, subtotal: unitPrice * qty };
  });
  const subtotal = canonicalItems.reduce((sum, item) => sum + item.subtotal, 0);
  const selectedServiceId = String(body.selectedService?.serviceId ?? "").trim();
  // Product checkout must never persist a client-supplied logistics price. Until a
  // canonical server quote is linked to the order, service cost remains pending.
  const serviceCost = 0;
  const taxRate = 11;
  const taxAmount = Math.round((subtotal + serviceCost) * taxRate / 100);
  const grandTotal = subtotal + serviceCost + taxAmount;
  const companyIds = await getAccessibleCompanyIds(user);
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtext($1))", [idempotencyKey]);
    const replay = await client.query(
      `select order_number from public.portal_product_orders
        where idempotency_key = $1 and portal_customer_id = $2 limit 1`,
      [idempotencyKey, user.id],
    );
    if (replay.rows[0]) {
      await client.query("commit");
      sendJson(response, 200, { orderNumber: replay.rows[0].order_number, alreadyProcessed: true });
      return;
    }
    const orderNumber = `CPO-${new Date().toISOString().slice(2,10).replaceAll("-", "")}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
    const order = await client.query(
      `insert into public.portal_product_orders (
         order_number, customer_name, email, phone, shipping_address, notes,
         subtotal, tax_amount, tax_rate, tax_treatment, grand_total, status,
         product_category, template_id, template_version, custom_field_values,
         uploaded_documents, checklist_status, packaging_notes, conditional_flags,
         shipping_method, order_type, shipment_cost, product_price,
         portal_customer_id, company_id, idempotency_key
       ) values (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,'exclusive',$10,'New Order',
         $11,$12,$13,$14::jsonb,$15::jsonb,$16::jsonb,$17,$18::jsonb,
         $19,$20,$21,$22,$23,$24,$25
       ) returning id, order_number`,
      [
        orderNumber, customerName, user.email, phone, shippingAddress, body.notes ? String(body.notes) : null,
        subtotal, taxAmount, taxRate, grandTotal,
        body.productCategory ?? null, body.templateId ?? null, body.templateVersion ?? null,
        JSON.stringify(body.customFieldValues ?? {}), JSON.stringify(body.uploadedDocuments ?? []),
        JSON.stringify(body.checklistStatus ?? {}), body.packagingNotes ?? null,
        JSON.stringify(body.conditionalFlags ?? {}), body.shippingMethod ?? null, body.orderType ?? "standard",
        serviceCost, subtotal, user.id, companyIds[0] ?? null, idempotencyKey,
      ],
    );
    for (const item of canonicalItems) {
      await client.query(
        `insert into public.portal_product_order_items (
           order_id, product_id, product_name, product_sku, unit, unit_price, qty, subtotal,
           weight_kg, length_cm, width_cm, height_cm, goods_type, product_scope, service_scope
         ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'customer_portal',$14)`,
        [
          order.rows[0].id, item.product.id, item.product.name, null, item.product.unit,
          item.unitPrice, item.qty, item.subtotal, item.product.weight_kg, item.product.length_cm,
          item.product.width_cm, item.product.height_cm, item.product.goods_type,
          selectedServiceId || null,
        ],
      );
    }
    await client.query("commit");
    sendJson(response, 201, { orderNumber: order.rows[0].order_number });
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function handlePortalCompatOrders(request, response, kind) {
  const user = await requireUser(request, response);
  if (!user) return;
  const companyIds = await getAccessibleCompanyIds(user);
  const params = [user.id, user.email, companyIds];

  if (kind === "orders") {
    if (request.method === "PATCH") {
      const id = Number(new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`).pathname.split("/").at(-2));
      if (!Number.isInteger(id) || id <= 0) {
        sendError(response, 400, "Order tidak valid.");
        return;
      }
      const updated = await query(
        `update public.orders
            set status = 'cancelled'
          where id = $1
            and status = 'draft'
            and ${tenantScopeSql({owner:null,emails:["customer_email","email"],customerParam:4,emailParam:2,companyParam:3})}
          returning id, coalesce(id::text, '') as doc_number, status,
                    coalesce(grand_total, total_amount, total, 0) as grand_total,
                    created_at, items, line_items`,
        [id, user.email, companyIds, user.id],
      );
      if (!updated.rows[0]) {
        sendError(response, 404, "Order tidak ditemukan atau tidak dapat dibatalkan.");
        return;
      }
      sendJson(response, 200, mapPortalOrder(updated.rows[0]));
      return;
    }
    if (request.method !== "GET") {
      sendError(response, 405, "Method tidak didukung.");
      return;
    }
    const result = await query(
      `select id, coalesce(id::text, '') as doc_number, status,
              coalesce(grand_total, total_amount, total, 0) as grand_total,
              created_at, items, line_items
         from public.orders
        where ${tenantScopeSql({owner:null,emails:["customer_email","email"],customerParam:3,emailParam:1,companyParam:2})}
        order by created_at desc
        limit 100`,
      [user.email, companyIds, user.id],
    );
    sendJson(response, 200, result.rows.map(mapPortalOrder));
    return;
  }

  if (kind === "logistic-orders") {
    if (request.method === "PATCH") {
      const id = Number(new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`).pathname.split("/").at(-2));
      if (!Number.isInteger(id) || id <= 0) {
        sendError(response, 400, "Logistic order tidak valid.");
        return;
      }
      const updated = await query(
        `update public.logistic_orders
            set status = 'Cancelled', updated_at = now()
          where id = $4
            and status in ('Order Received', 'New Order', 'draft')
            and ${tenantScopeSql({emails:["email"]})}
          returning id, order_number, status, grand_total, created_at,
                    shipment_type, origin, destination`,
        params.concat(id),
      );
      if (!updated.rows[0]) {
        sendError(response, 404, "Logistic order tidak ditemukan atau tidak dapat dibatalkan.");
        return;
      }
      sendJson(response, 200, mapPortalLogisticOrder(updated.rows[0]));
      return;
    }
    if (request.method !== "GET") {
      sendError(response, 405, "Method tidak didukung.");
      return;
    }
    const result = await query(
      `select id, order_number, status, grand_total, created_at,
              shipment_type, origin, destination
         from public.logistic_orders
        where ${tenantScopeSql({emails:["email"]})}
        order by created_at desc
        limit 100`,
      [user.id, null, companyIds],
    );
    sendJson(response, 200, result.rows.map(mapPortalLogisticOrder));
    return;
  }

  if (kind === "product-orders") {
    if (request.method !== "GET") {
      sendError(response, 405, "Method tidak didukung.");
      return;
    }
    const result = await query(
      `select id, order_number, status, grand_total, created_at, tracking_token
         from public.portal_product_orders
        where ${tenantScopeSql({emails:["email"]})}
        order by created_at desc
        limit 100`,
      params,
    );
    sendJson(response, 200, result.rows.map(mapPortalProductOrder));
    return;
  }

  if (kind === "service-orders") {
    if (request.method !== "GET") {
      sendError(response, 405, "Method tidak didukung.");
      return;
    }
    const result = await query(
      `select id, request_number, request_type, trade_type, status,
              total_estimated_price, total_quoted_price, package_name_snapshot, created_at
         from public.customer_service_requests
        where ${tenantScopeSql({legacyOwner:"customer_id",emails:["customer_email"]})}
        order by created_at desc
        limit 100`,
      params,
    );
    sendJson(response, 200, result.rows.map(mapPortalServiceOrder));
    return;
  }

  sendError(response, 404, "Portal order route not found.");
}

async function handlePortalDashboardStats(request, response) {
  const user = await requireUser(request, response);
  if (!user) return;
  // Vendor dashboard shares this historical URL, but is not a customer.
  // Never return customer AR or order aggregates based on vendor membership.
  if (user.role === "vendor") {
    await handleVendorPortalRoutes({request,response,user,url:new URL("http://portal.local/api/portal/vendor/dashboard-stats"),sendJson,sendError,sendEmpty});
    return;
  }
  if (user.role !== "customer") {
    sendError(response,403,"Akses dashboard pelanggan diperlukan.");
    return;
  }
  const companyIds = await getAccessibleCompanyIds(user);
  const params = [user.id, user.email, companyIds];
  const [logistic, product, service, trucking, airFreight, oceanFreight, invoices] = await Promise.all([
    query(
      `select count(*)::int as total,
              count(*) filter (where status not in ('Completed','Cancelled','completed','cancelled','delivered'))::int as active,
              count(*) filter (where status in ('Completed','completed','delivered','done'))::int as completed
         from public.logistic_orders
        where ${tenantScopeSql({emails:["email"]})}`,
      params,
    ),
    query(
      `select count(*)::int as total,
              count(*) filter (where status not in ('Completed','Cancelled','completed','cancelled','delivered'))::int as active,
              count(*) filter (where status in ('Completed','completed','delivered','done'))::int as completed
         from public.portal_product_orders
        where ${tenantScopeSql({emails:["email"]})}`,
      params,
    ),
    query(
      `select count(*)::int as total,
              count(*) filter (where status not in ('completed','cancelled','done','rejected'))::int as active,
              count(*) filter (where status in ('completed','done'))::int as completed
         from public.customer_service_requests
        where ${tenantScopeSql({legacyOwner:"customer_id",emails:["customer_email"]})}`,
      params,
    ),
    query(
      `select count(*)::int as total,
              count(*) filter (where status not in ('completed','cancelled'))::int as active,
              count(*) filter (where status = 'completed')::int as completed
         from public.trucking_booking_requests
        where ${tenantScopeSql({legacyOwner:"customer_id",companyParam:2})}`,
      [user.id, companyIds],
    ),
    query(
      `select count(*)::int as total,
              count(*) filter (where coalesce(tracking_status,status) not in ('completed','delivered','cancelled'))::int as active,
              count(*) filter (where coalesce(tracking_status,status) in ('completed','delivered'))::int as completed
         from public.air_freight_orders
        where ${tenantScopeSql({legacyOwner:"customer_id",emails:["customer_email"]})}`,
      params,
    ),
    query(
      `select count(*)::int as total,
              count(*) filter (where coalesce(tracking_status,status) not in ('completed','delivered','cancelled'))::int as active,
              count(*) filter (where coalesce(tracking_status,status) in ('completed','delivered'))::int as completed
         from public.ocean_freight_orders
        where ${tenantScopeSql({legacyOwner:"customer_id",emails:["customer_email"]})}`,
      params,
    ),
    query(
      `select count(*) filter (where payment_status <> 'paid')::int as outstanding_count,
              coalesce(sum(greatest(grand_total - amount_paid, 0))
                filter (where payment_status <> 'paid'), 0) as outstanding_amount
         from public.sales_documents
        where invoice_status = 'invoiced'
          and ${tenantScopeSql({owner:"customer_id",companyParam:2})}`,
      [user.id, companyIds],
    ),
  ]);
  const rows = [
    logistic.rows[0],
    product.rows[0],
    service.rows[0],
    trucking.rows[0],
    airFreight.rows[0],
    oceanFreight.rows[0],
  ];
  sendJson(response, 200, {
    totalOrders: rows.reduce((sum, row) => sum + Number(row?.total ?? 0), 0),
    activeOrders: rows.reduce((sum, row) => sum + Number(row?.active ?? 0), 0),
    completedOrders: rows.reduce((sum, row) => sum + Number(row?.completed ?? 0), 0),
    invoiceOutstandingCount: Number(invoices.rows[0]?.outstanding_count ?? 0),
    invoiceOutstandingAmount: Number(invoices.rows[0]?.outstanding_amount ?? 0),
    trackingActive:
      Number(logistic.rows[0]?.active ?? 0)
      + Number(trucking.rows[0]?.active ?? 0)
      + Number(airFreight.rows[0]?.active ?? 0)
      + Number(oceanFreight.rows[0]?.active ?? 0),
  });
}

function serviceItemResponse(row) {
  return {
    id: Number(row.id),
    itemType: row.item_type,
    serviceCategory: row.service_category ?? null,
    sequenceNo: Number(row.sequence_no ?? 1),
    title: row.title,
    description: row.description ?? "",
    formData: row.form_data ?? {},
    requiredDocuments: row.required_documents ?? [],
    isRequired: Boolean(row.is_required),
    status: row.status,
    estimatedPrice: row.estimated_price == null ? null : Number(row.estimated_price),
    quotedPrice: row.quoted_price == null ? null : Number(row.quoted_price),
  };
}

async function getOwnedServiceRequest(user, requestId, db) {
  const companyIds = await getAccessibleCompanyIds(user, db, true);
  const result = await db(
    `select id, request_number, request_type, trade_type, order_mode,
            package_id, package_name_snapshot, pricing_mode, status,
            customer_name, customer_email, customer_phone, customer_company,
            notes, admin_notes, created_at, updated_at, submitted_at
       from public.customer_service_requests
      where id = $1
        and ${tenantScopeSql({legacyOwner:"customer_id",emails:["customer_email"],customerParam:2,companyParam:3,emailParam:4})}
      limit 1 for update`,
    [requestId, user.id, companyIds, user.email],
  );
  return result.rows[0] ?? null;
}

async function getServiceRequestItems(requestId, db) {
  const result = await db(
    `select id, item_type, service_category, sequence_no, title, description,
            form_data, required_documents, is_required, status,
            estimated_price, quoted_price
       from public.customer_service_request_items
      where request_id = $1
      order by sequence_no, id`,
    [requestId],
  );
  return result.rows.map(serviceItemResponse);
}

function serviceRequestResponse(row, items = []) {
  return {
    id: Number(row.id),
    requestNumber: row.request_number,
    requestType: row.request_type,
    tradeType: row.trade_type,
    orderMode: row.order_mode,
    packageId: row.package_id == null ? null : Number(row.package_id),
    packageName: row.package_name_snapshot ?? null,
    pricingMode: row.pricing_mode,
    status: row.status,
    customerName: row.customer_name,
    customerEmail: row.customer_email,
    customerPhone: row.customer_phone ?? "",
    customerCompany: row.customer_company ?? "",
    notes: row.notes ?? "",
    adminNotes: row.admin_notes ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
    submittedAt: row.submitted_at ?? null,
    items,
  };
}

// Hold membership and parent-row locks across service-request reads/writes.
// Publish the HTTP response only once commit succeeds (or a rejected operation is rolled back).
async function handleCustomerServiceRoutes(request, response, url, user, body = {}) {
  const client = await pool.connect();
  const db = client.query.bind(client);
  let outcome;
  const reply = {
    json: (status, value) => { outcome = { status, value }; },
    error: (status, message) => { outcome = { status, value: { message } }; },
    empty: (status) => { outcome = { status, empty: true }; },
  };
  let handled;
  try {
    await db("begin isolation level read committed");
    handled = await handleCustomerServiceRoutesInTransaction(request, url, user, body, db, reply);
    if (handled && !outcome) throw Error("Service request response missing");
    await db(!handled || outcome.status >= 400 ? "rollback" : "commit");
  } catch (error) {
    await db("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  if (handled) {
    if (outcome.empty) sendEmpty(response, outcome.status);
    else sendJson(response, outcome.status, outcome.value);
  }
  return handled;
}

async function handleCustomerServiceRoutesInTransaction(request, url, user, body, db, reply) {
  const pathMatch = url.pathname.match(/^\/api\/customer-service-requests\/(\d+)(?:\/(items|submit))?(?:\/(\d+))?$/);
  const trackMatch = url.pathname.match(/^\/api\/customer-service-requests\/by-number\/([^/]+)$/);
  const packageApplyMatch = url.pathname.match(/^\/api\/service-packages\/(\d+)\/apply\/(\d+)$/);
  const requestId = pathMatch ? Number(pathMatch[1]) : null;

  if (request.method === "GET" && trackMatch) {
    const requestNumber = decodeURIComponent(trackMatch[1]);
    const companyIds = await getAccessibleCompanyIds(user, db, true);
    const result = await db(
      `select id, request_number, trade_type, status, notes, admin_notes,
              created_at, updated_at
         from public.customer_service_requests
        where request_number = $1
          and ${tenantScopeSql({legacyOwner:"customer_id",emails:["customer_email"],customerParam:2,companyParam:3,emailParam:4})}
        limit 1 for update`,
      [requestNumber, user.id, companyIds, user.email],
    );
    const row = result.rows[0];
    if (!row) {
      reply.error(404, "Service request tidak ditemukan.");
      return true;
    }
    const items = await getServiceRequestItems(row.id, db);
    const documents = await db(
      `select id, file_name, document_type, verification_status
         from public.customer_service_request_documents
        where request_id = $1
        order by created_at, id`,
      [row.id],
    );
    reply.json(200, {
      requestNumber: row.request_number,
      tradeType: row.trade_type,
      status: row.status,
      notes: row.notes ?? null,
      adminNotes: row.admin_notes ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at ?? row.created_at,
      items: items.map((item) => ({
        id: item.id,
        title: item.title,
        description: item.description,
        status: item.status,
      })),
      documents: documents.rows.map((document) => ({
        id: Number(document.id),
        fileName: document.file_name ?? null,
        documentType: document.document_type,
        verificationStatus: document.verification_status ?? "pending",
      })),
    });
    return true;
  }

  if (request.method === "GET" && pathMatch && !pathMatch[2]) {
    const row = await getOwnedServiceRequest(user, requestId, db);
    if (!row) {
      reply.error(404, "Service request tidak ditemukan.");
      return true;
    }
    reply.json(200, serviceRequestResponse(row, await getServiceRequestItems(row.id, db)));
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/customer-service-requests") {
    const customerName = String(body.customerName ?? "").trim();
    const customerEmail = String(body.customerEmail ?? "").trim().toLowerCase();
    const tradeType = String(body.tradeType ?? "").trim().toUpperCase();
    const orderMode = String(body.orderMode ?? "ITEM_MANDIRI").trim().toUpperCase();
    if (!customerName || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(customerEmail)) {
      reply.error(400, "Nama dan email customer wajib diisi.");
      return true;
    }
    if (!["EXPORT", "IMPORT", "DOMESTIC"].includes(tradeType)) {
      reply.error(400, "Trade type tidak valid.");
      return true;
    }
    if (!["ITEM_MANDIRI", "PAKET_BORONGAN"].includes(orderMode)) {
      reply.error(400, "Order mode tidak valid.");
      return true;
    }
    if (customerEmail !== String(user.email ?? "").trim().toLowerCase()) {
      reply.error(403, "Email service request harus menggunakan email akun yang sedang login.");
      return true;
    }
    const companyIds = await getAccessibleCompanyIds(user, db, true);
    const result = await db(
      `insert into public.customer_service_requests (
         id, request_number, customer_id, customer_name, customer_email,
         customer_phone, customer_company, request_type, trade_type, order_mode,
         pricing_mode, status, notes, portal_customer_id, company_id
       ) values (
         nextval('public.customer_service_requests_id_seq'),
         concat('CSR-', to_char(clock_timestamp(), 'YYMMDD'), '-',
                lpad(currval('public.customer_service_requests_id_seq')::text, 6, '0')),
         $1, $2, $3, $4, $5, 'service', $6, $7, $8, 'draft', $9, $1, $10
       )
       returning id, request_number`,
      [
        user.id,
        customerName,
        customerEmail,
        body.customerPhone ? String(body.customerPhone).trim() : null,
        body.customerCompany ? String(body.customerCompany).trim() : null,
        tradeType,
        orderMode,
        body.pricingMode ? String(body.pricingMode).trim().toUpperCase() : "PER_ITEM",
        body.notes ? String(body.notes).trim() : null,
        companyIds[0] ?? null,
      ],
    );
    reply.json(201, {
      id: Number(result.rows[0].id),
      requestNumber: result.rows[0].request_number,
    });
    return true;
  }

  if (request.method === "GET" && url.pathname === "/api/service-packages") {
    const tradeType = String(url.searchParams.get("tradeType") ?? "").trim().toUpperCase();
    const result = await db(
      `select p.id, p.package_code, p.package_name, p.package_type,
              p.trade_type, p.description, p.pricing_mode, p.icon_emoji,
              i.id as item_id, i.item_type, i.item_title, i.is_required,
              i.sequence_no, i.required_documents, i.description as item_description
         from public.service_packages p
         left join public.service_package_items i on i.package_id = p.id
        where p.is_active = true
          and ($1 = '' or upper(p.trade_type) = $1)
        order by p.sort_order, p.id, i.sequence_no, i.id`,
      [tradeType],
    );
    const packages = new Map();
    for (const row of result.rows) {
      if (!packages.has(row.id)) {
        packages.set(row.id, {
          id: Number(row.id),
          packageCode: row.package_code,
          packageName: row.package_name,
          packageType: row.package_type,
          tradeType: row.trade_type,
          description: row.description ?? null,
          pricingMode: row.pricing_mode,
          iconEmoji: row.icon_emoji ?? "📦",
          items: [],
        });
      }
      if (row.item_id) {
        packages.get(row.id).items.push({
          id: Number(row.item_id),
          itemType: row.item_type,
          itemTitle: row.item_title,
          isRequired: Boolean(row.is_required),
          sequenceNo: Number(row.sequence_no ?? 1),
          requiredDocuments: row.required_documents ?? [],
          description: row.item_description ?? null,
        });
      }
    }
    reply.json(200, [...packages.values()]);
    return true;
  }

  if (request.method === "POST" && packageApplyMatch) {
    const packageId = Number(packageApplyMatch[1]);
    const targetRequestId = Number(packageApplyMatch[2]);
    const serviceRequest = await getOwnedServiceRequest(user, targetRequestId, db);
    if (!serviceRequest) {
      reply.error(404, "Service request tidak ditemukan.");
      return true;
    }
    if (!["draft", "revision_requested"].includes(serviceRequest.status)) {
      reply.error(409, "Service request sudah tidak dapat diubah.");
      return true;
    }
    const packageResult = await db(
      `select id, package_name, trade_type
         from public.service_packages
        where id = $1 and is_active = true
        limit 1`,
      [packageId],
    );
    const packageRow = packageResult.rows[0];
    if (!packageRow || String(packageRow.trade_type).toUpperCase() !== String(serviceRequest.trade_type).toUpperCase()) {
      reply.error(400, "Paket tidak sesuai dengan trade type.");
      return true;
    }
    await db(
      `update public.customer_service_requests
          set package_id = $1, package_name_snapshot = $2,
              order_mode = 'PAKET_BORONGAN', updated_at = now()
        where id = $3`,
      [packageId, packageRow.package_name, targetRequestId],
    );
    const packageItems = await db(
      `select item_type, service_category, item_title, is_required,
              sequence_no, required_documents, description
         from public.service_package_items
        where package_id = $1
        order by sequence_no, id`,
      [packageId],
    );
    for (const item of packageItems.rows) {
      await db(
        `insert into public.customer_service_request_items (
           request_id, item_type, service_category, sequence_no, title,
           description, required_documents, is_required
         )
         select $1, $2, $3, $4, $5, $6, $7::jsonb, $8
          where not exists (
            select 1 from public.customer_service_request_items
             where request_id = $1 and item_type = $2 and title = $5
          )`,
        [
          targetRequestId,
          item.item_type,
          item.service_category,
          item.sequence_no,
          item.item_title,
          item.description,
          JSON.stringify(item.required_documents ?? []),
          Boolean(item.is_required),
        ],
      );
    }
    reply.json(200, { items: await getServiceRequestItems(targetRequestId, db) });
    return true;
  }

  if (pathMatch && pathMatch[2] === "submit" && request.method === "POST") {
    const serviceRequest = await getOwnedServiceRequest(user, requestId, db);
    if (!serviceRequest) {
      reply.error(404, "Service request tidak ditemukan.");
      return true;
    }
    const items = await getServiceRequestItems(requestId, db);
    if (!items.length) {
      reply.error(400, "Tambahkan minimal satu item layanan.");
      return true;
    }
    if (serviceRequest.status === "submitted") {
      reply.json(200, { ok: true, requestNumber: serviceRequest.request_number, alreadyProcessed: true });
      return true;
    }
    if (!["draft", "revision_requested"].includes(serviceRequest.status)) {
      reply.error(409, "Service request sudah dikirim.");
      return true;
    }
    const submitted = await db(
      `update public.customer_service_requests
          set status = 'submitted', submitted_at = coalesce(submitted_at, now()), updated_at = now()
        where id = $1 and status in ('draft','revision_requested')
        returning request_number`,
      [requestId],
    );
    if (!submitted.rows[0]) {
      reply.error(409, "Status service request berubah. Muat ulang sebelum mencoba lagi.");
      return true;
    }
    reply.json(200, { ok: true, requestNumber: submitted.rows[0].request_number });
    return true;
  }

  if (pathMatch && pathMatch[2] === "items" && request.method === "POST") {
    const serviceRequest = await getOwnedServiceRequest(user, requestId, db);
    if (!serviceRequest) {
      reply.error(404, "Service request tidak ditemukan.");
      return true;
    }
    if (!["draft", "revision_requested"].includes(serviceRequest.status)) {
      reply.error(409, "Service request sudah tidak dapat diubah.");
      return true;
    }
    const itemType = String(body.itemType ?? "").trim();
    const title = String(body.title ?? "").trim();
    if (!itemType || !title) {
      reply.error(400, "Jenis dan judul item wajib diisi.");
      return true;
    }
    const result = await db(
      `insert into public.customer_service_request_items (
         request_id, item_type, title, description, form_data,
         required_documents, is_required, sequence_no
       ) values (
         $1, $2, $3, $4, $5::jsonb, $6::jsonb, false,
         coalesce((select max(sequence_no) + 1 from public.customer_service_request_items where request_id = $1), 1)
       )
       returning id, item_type, service_category, sequence_no, title, description,
                 form_data, required_documents, is_required, status,
                 estimated_price, quoted_price`,
      [
        requestId,
        itemType,
        title,
        body.description ? String(body.description) : null,
        JSON.stringify(body.formData ?? {}),
        JSON.stringify(body.requiredDocuments ?? []),
      ],
    );
    reply.json(201, serviceItemResponse(result.rows[0]));
    return true;
  }

  if (pathMatch && pathMatch[2] === "items" && pathMatch[3]) {
    const itemId = Number(pathMatch[3]);
    const serviceRequest = await getOwnedServiceRequest(user, requestId, db);
    if (!serviceRequest) {
      reply.error(404, "Service request tidak ditemukan.");
      return true;
    }
    if (!["draft", "revision_requested"].includes(serviceRequest.status)) {
      reply.error(409, "Service request sudah tidak dapat diubah.");
      return true;
    }
    if (request.method === "DELETE") {
      const deleted = await db(
        `delete from public.customer_service_request_items
          where id = $1 and request_id = $2 and is_required = false
          returning id`,
        [itemId, requestId],
      );
      if (!deleted.rows[0]) {
        reply.error(409, "Item wajib tidak dapat dihapus atau item layanan tidak ditemukan.");
        return true;
      }
      reply.empty(204);
      return true;
    }
    if (request.method === "PUT") {
      const itemType = String(body.itemType ?? "").trim();
      const title = String(body.title ?? "").trim();
      if (!itemType || !title) {
        reply.error(400, "Jenis dan judul item wajib diisi.");
        return true;
      }
      const result = await db(
        `update public.customer_service_request_items
            set item_type = $1, title = $2, description = $3,
                form_data = $4::jsonb, required_documents = $5::jsonb,
                updated_at = now()
          where id = $6 and request_id = $7 and is_required = false
          returning id, item_type, service_category, sequence_no, title, description,
                    form_data, required_documents, is_required, status,
                    estimated_price, quoted_price`,
        [
          itemType,
          title,
          body.description ? String(body.description) : null,
          JSON.stringify(body.formData ?? {}),
          JSON.stringify(body.requiredDocuments ?? []),
          itemId,
          requestId,
        ],
      );
      if (!result.rows[0]) {
        reply.error(404, "Item layanan tidak ditemukan.");
        return true;
      }
      reply.json(200, serviceItemResponse(result.rows[0]));
      return true;
    }
  }

  return false;
}

const consumePortalRateLimit = createDistributedRateLimiter({ query });
async function allowPublicQuote(request) {
  return consumePortalRateLimit(`public-quote:ip:${trustedRateLimitPeer(request)}`, 20, 15 * 60 * 1000);
}

async function handlePublicCalculatorQuote(request, response, body = {}) {
  if (!await allowPublicQuote(request)) {
    sendError(response, 429, "Terlalu banyak permintaan quotation. Silakan coba lagi beberapa saat.");
    return;
  }
  const customerName = String(body.customerName ?? body.name ?? "").trim();
  const customerEmail = String(body.customerEmail ?? body.email ?? "").trim().toLowerCase();
  const customerPhone = String(body.customerPhone ?? body.whatsapp ?? "").trim() || null;
  const service = String(body.service ?? "").trim();
  const tradeType = service === "customs"
    ? "IMPORT"
    : ["domestic", "warehousing"].includes(service)
      ? "DOMESTIC"
      : "EXPORT";
  if (!customerName || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(customerEmail)) {
    sendError(response, 400, "Nama dan email customer wajib diisi.");
    return;
  }
  if (!service) {
    sendError(response, 400, "Jenis layanan wajib diisi.");
    return;
  }

  const notes = JSON.stringify({
    source: "customer_portal_calculator",
    service,
    origin: body.origin ?? null,
    destination: body.destination ?? null,
    cargoDesc: body.cargoDesc ?? null,
    cargoValue: body.cargoValue ?? null,
    incoterms: body.incoterms ?? null,
    insurance: Boolean(body.insurance),
    result: body.result ?? null,
    extraData: body.extraData ?? null,
    notes: body.notes ?? null,
  }).slice(0, 12000);
  const result = await query(
    `insert into public.customer_service_requests (
       id, request_number, customer_id, customer_name, customer_email,
       customer_phone, request_type, trade_type, order_mode,
       pricing_mode, status, notes
     ) values (
       nextval('public.customer_service_requests_id_seq'),
       concat('CSR-', to_char(clock_timestamp(), 'YYMMDD'), '-',
              lpad(currval('public.customer_service_requests_id_seq')::text, 6, '0')),
       null, $1, $2, $3, 'service', $4, 'ITEM_MANDIRI',
       'PER_ITEM', 'draft', $5
     )
     returning id, request_number`,
    [customerName, customerEmail, customerPhone, tradeType, notes],
  );
  sendJson(response, 201, {
    ok: true,
    id: Number(result.rows[0].id),
    requestNumber: result.rows[0].request_number,
  });
}

async function handleServiceProfile(request, response, url, user, body = {}) {
  const email = String(url.searchParams.get("email") ?? body.email ?? user.email).trim().toLowerCase();
  if (!email || (email !== user.email && user.role !== "admin")) {
    sendError(response, 403, "Profile hanya dapat diakses oleh pemiliknya.");
    return;
  }
  if (request.method === "GET") {
    const result = await query(
      `select company_name, npwp, nib, company_address, pic_name, pic_whatsapp,
              pic_email, legal_doc_url, ktp_pic_url, surat_kuasa_url,
              api_nik_izin_url, additional_notes, profile_status, is_verified
         from public.portal_customer_profiles
        where customer_id = $1 or lower(coalesce(pic_email, guest_email, '')) = $2
        order by customer_id = $1 desc, updated_at desc nulls last
        limit 1`,
      [user.id, email],
    );
    const row = result.rows[0];
    if (!row) {
      sendJson(response, 200, {});
      return;
    }
    const profileDocumentUrl = async (path) => {
      if (!path) return "";
      const expectedPrefix = `customers/${Number(user.id)}/`;
      return String(path).startsWith(expectedPrefix) ? await signedDocumentUrl(path) : "";
    };
    sendJson(response, 200, {
      companyName: row.company_name ?? "",
      npwp: row.npwp ?? "",
      nib: row.nib ?? "",
      companyAddress: row.company_address ?? "",
      picName: row.pic_name ?? "",
      picWhatsapp: row.pic_whatsapp ?? "",
      picEmail: row.pic_email ?? email,
      legalDocUrl: await profileDocumentUrl(row.legal_doc_url),
      ktpPicUrl: await profileDocumentUrl(row.ktp_pic_url),
      suratKuasaUrl: await profileDocumentUrl(row.surat_kuasa_url),
      apiNikIzinUrl: await profileDocumentUrl(row.api_nik_izin_url),
      additionalNotes: row.additional_notes ?? "",
      profileStatus: row.profile_status ?? "draft",
      isVerified: Boolean(row.is_verified),
    });
    return;
  }
  if (request.method === "PUT") {
    const expectedDocumentPrefix = `customers/${Number(user.id)}/`;
    for (const field of ["legalDocUrl", "ktpPicUrl", "suratKuasaUrl", "apiNikIzinUrl"]) {
      const value = String(body[field] ?? "").trim();
      if (value && !value.startsWith(expectedDocumentPrefix)) {
        sendError(response, 400, "Object path dokumen profil tidak valid.");
        return;
      }
    }
    const values = [
      body.companyName ?? null, body.npwp ?? null, body.nib ?? null,
      body.companyAddress ?? null, body.picName ?? null, body.picWhatsapp ?? null,
      body.picEmail ?? email, body.legalDocUrl ?? null, body.ktpPicUrl ?? null,
      body.suratKuasaUrl ?? null, body.apiNikIzinUrl ?? null,
      body.additionalNotes ?? null, user.id,
    ];
    const existing = await query(
      `select id
         from public.portal_customer_profiles
        where customer_id = $1
        order by updated_at desc nulls last, id desc
        limit 1`,
      [user.id],
    );
    if (existing.rows[0]) {
      await query(
        `update public.portal_customer_profiles
            set company_name = $1, npwp = $2, nib = $3, company_address = $4,
                pic_name = $5, pic_whatsapp = $6, pic_email = $7,
                legal_doc_url = $8, ktp_pic_url = $9, surat_kuasa_url = $10,
                api_nik_izin_url = $11, additional_notes = $12, updated_at = now()
          where id = $13`,
        values,
      );
    } else {
      await query(
        `insert into public.portal_customer_profiles (
           customer_id, company_name, npwp, nib, company_address, pic_name,
           pic_whatsapp, pic_email, legal_doc_url, ktp_pic_url, surat_kuasa_url,
           api_nik_izin_url, additional_notes, profile_status, updated_at
         ) values ($13, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'draft', now())`,
        values,
      );
    }
    sendJson(response, 200, { ok: true });
    return;
  }
  sendError(response, 405, "Method tidak didukung.");
}

function logisticItemResponse(row) {
  return {
    id: Number(row.id),
    orderId: Number(row.order_id),
    category: row.category,
    serviceName: row.service_name,
    calculatorType: row.calculator_type,
    inputData: row.input_data ?? {},
    calculationResult: row.calculation_result ?? {},
    subtotal: Number(row.subtotal ?? 0),
    createdAt: row.created_at,
    itemSource: row.item_source ?? null,
    vendorCatalogItemId: row.vendor_catalog_item_id == null ? null : Number(row.vendor_catalog_item_id),
    vendorId: row.vendor_id == null ? null : Number(row.vendor_id),
    serviceType: row.service_type ?? null,
    priceSnapshot: row.price_snapshot ?? null,
    calculationInput: row.calculation_input ?? null,
    templateSnapshot: null,
  };
}

async function getLogisticItems(orderId) {
  const result = await query(
    `select id, order_id, category, service_name, calculator_type,
            input_data, calculation_result, subtotal, created_at, item_source,
            vendor_catalog_item_id, vendor_id, service_type, price_snapshot,
            calculation_input
       from public.logistic_order_items
      where order_id = $1
      order by id`,
    [orderId],
  );
  return result.rows.map(logisticItemResponse);
}


async function logisticManualPaymentAccount() {
  const providerCompanyId = Number(process.env.LOGISTIC_PROVIDER_COMPANY_ID ?? 1);
  const result = await query(
    `select a.bank_name,a.account_number,
            coalesce(nullif(a.account_holder,''),coalesce(c.company_name,c.legal_name,c.name)) as account_holder,
            coalesce(nullif(a.currency_code,''),nullif(a.currency,''),'IDR') as currency
       from public.company_bank_accounts a
       left join public.companies c on c.id=a.company_id
      where a.company_id=$1
        and coalesce(a.is_active,true)=true
        and lower(coalesce(a.account_type,''))='bank'
        and nullif(trim(coalesce(a.account_number,'')),'') is not null
      order by coalesce(a.is_default,false) desc,a.id
      limit 1`,
    [providerCompanyId],
  ).catch(() => ({ rows: [] }));
  const row = result.rows[0];
  return row
    ? {
        bankName: row.bank_name,
        accountNumber: row.account_number,
        accountHolder: row.account_holder,
        currency: row.currency ?? "IDR",
      }
    : null;
}

async function logisticOrderResponse(row, items = []) {
  let paymentProofUrl = null;
  if (row.payment_proof_url) {
    const expectedPrefix = `customers/${Number(row.portal_customer_id)}/`;
    if (String(row.payment_proof_url).startsWith(expectedPrefix)) {
      paymentProofUrl = await signedDocumentUrl(row.payment_proof_url);
    }
  }

  const [paylabs, manualPaymentAccount] = await Promise.all([
    getLogisticPaylabsState(row).catch(() => ({
      configured: false,
      sandboxMode: false,
      activeMethods: [],
      latestPayment: null,
      hasPendingPayment: false,
      canCreate: false,
    })),
    logisticManualPaymentAccount(),
  ]);

  return {
    id: Number(row.id),
    orderNumber: row.order_number,
    companyName: row.company_name,
    customerName: row.customer_name,
    email: row.email,
    phone: row.phone,
    shipmentType: row.shipment_type,
    origin: row.origin,
    destination: row.destination,
    commodity: row.commodity ?? null,
    cargoDescription: row.cargo_description ?? null,
    grossWeight: row.gross_weight == null ? null : Number(row.gross_weight),
    volumeCbm: row.volume_cbm == null ? null : Number(row.volume_cbm),
    jumlahKoli: row.jumlah_koli == null ? null : Number(row.jumlah_koli),
    requiredDate: row.required_date ?? null,
    notes: row.notes ?? null,
    paymentType: row.payment_type ?? null,
    paymentMethod: row.payment_method ?? null,
    namaPenerima: row.nama_penerima ?? null,
    nomorPenerima: row.nomor_penerima ?? null,
    jamOrder: row.jam_order ?? null,
    source: row.source,
    subtotal: Number(row.subtotal ?? 0),
    tax: Number(row.tax ?? 0),
    grandTotal: Number(row.grand_total ?? 0),
    status: row.status,
    approvedQuoteId: row.approved_quote_id == null ? null : Number(row.approved_quote_id),
    adminApprovalStatus: row.admin_approval_status ?? null,
    approvedAt: row.approved_at ?? null,
    approvedVendorId: row.approved_vendor_id == null ? null : Number(row.approved_vendor_id),
    finalSellingPrice: row.final_selling_price == null ? null : Number(row.final_selling_price),
    quotationSentAt: row.quotation_sent_at ?? null,
    customerQuoteStatus: row.customer_quote_status ?? null,
    termsConditions: row.terms_conditions ?? null,
    quoteNotes: row.quote_notes ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
    transportMode: row.transport_mode ?? null,
    originDistrict: row.origin_district ?? null,
    destDistrict: row.dest_district ?? null,
    pickupDate: row.pickup_date ?? null,
    pickupTime: row.pickup_time ?? null,
    truckType: row.truck_type ?? null,
    originPort: row.origin_port ?? null,
    destPort: row.dest_port ?? null,
    weightKg: row.weight_kg == null ? null : Number(row.weight_kg),
    incoterm: row.incoterm ?? null,
    etd: row.etd ?? null,
    eta: row.eta ?? null,
    paymentStatus: row.payment_status ?? null,
    paymentProofUrl,
    paylabs,
    manualPaymentAccount,
    items,
  };
}

async function getOwnedLogisticOrder(user, orderNumber) {
  const companyIds = await getAccessibleCompanyIds(user);
  const result = await query(
    `select *
       from public.logistic_orders
      where order_number = $1
        and ${tenantScopeSql({emails:["email"],customerParam:2,emailParam:3,companyParam:4})}
      limit 1`,
    [orderNumber, user.id, user.email, companyIds],
  );
  return result.rows[0] ?? null;
}

const PASSENGER_TRUCKING_VEHICLE_IDS = new Set(["mobil", "mobil-xl"]);

const TRUCKING_VEHICLE_RATE_KEYS = {
  mobil: "pickup",
  "mobil-xl": "pickup",
  van: "blindVan",
  "pickup-kecil": "pickup",
  "box-kecil": "CDE",
  engkel: "CDE",
  "double-engkel": "CDD",
  "cdd-long": "CDD",
  fuso: "Fuso",
  tronton: "Wingbox",
  "truk-trailer": "Trailer 40FT",
};

function normalizeTruckingDeliveryStops(value, { requireContact = true, fallbackName = "", fallbackPhone = "" } = {}) {
  if (!Array.isArray(value)) return [];
  if (value.length > 20) {
    const error = new Error("Maksimal 20 alamat pengantaran tambahan per booking.");
    error.statusCode = 400;
    throw error;
  }
  return value.map((stop, index) => {
    const normalized = {
      area: String(stop?.area ?? "").trim(),
      address: String(stop?.address ?? "").trim(),
      pic: requireContact ? String(stop?.pic ?? "").trim() : String(fallbackName ?? "").trim(),
      phone: requireContact ? String(stop?.phone ?? "").trim() : String(fallbackPhone ?? "").trim(),
    };
    if (
      !normalized.area
      || !normalized.address
      || (requireContact && (!normalized.pic || !normalized.phone))
    ) {
      const error = new Error(`Data pengantaran tambahan ${index + 2} belum lengkap.`);
      error.statusCode = 400;
      throw error;
    }
    return normalized;
  });
}

async function calculateCanonicalTruckingEstimate(body) {
  const vehicleType = String(body.vehicle_type ?? "").trim();
  const canonicalVehicle = TRUCKING_VEHICLE_RATE_KEYS[vehicleType];
  if (!canonicalVehicle) {
    const error = new Error("Tarif canonical untuk jenis kendaraan ini belum dikonfigurasi.");
    error.statusCode = 422;
    throw error;
  }
  const result = await query(
    `select rs.rate_key, rs.value_amount
       from public.logistics_rate_cards rc
       join public.logistics_service_rates rs on rs.rate_card_id = rc.id
      where rc.is_active = true
        and rc.service_type::text = 'trucking'
        and (rc.valid_from is null or rc.valid_from <= now())
        and (rc.valid_to is null or rc.valid_to >= now())
        and (
          (rs.rate_key in ('vehicleRate','vehicleRates','ratePerVehicle') and lower(regexp_replace(coalesce(rs.vehicle_type,''), '[^a-z0-9]', '', 'g')) = lower(regexp_replace($1, '[^a-z0-9]', '', 'g')))
          or rs.rate_key in ('loadingFee','unloadingFee','overnightFee','multidropFee','multidropFeePerDrop')
        )
      order by rc.updated_at desc nulls last, rc.id desc, rs.id desc`,
    [canonicalVehicle],
  );
  const rates = new Map(result.rows.map((row) => [row.rate_key, Number(row.value_amount)]));
  const base = rates.get("vehicleRate") ?? rates.get("vehicleRates") ?? rates.get("ratePerVehicle");
  if (!Number.isFinite(base)) {
    const error = new Error("Tarif canonical trucking belum dikonfigurasi.");
    error.statusCode = 503;
    throw error;
  }
  const tripCount = Math.max(1, Math.min(100, Math.trunc(Number(body.jumlah_trip) || 1)));
  const isPassengerVehicle = PASSENGER_TRUCKING_VEHICLE_IDS.has(vehicleType);
  const loading = !isPassengerVehicle && body.with_loading_helper ? Number(rates.get("loadingFee") ?? 0) : 0;
  const unloading = !isPassengerVehicle && body.with_unloading_helper ? Number(rates.get("unloadingFee") ?? 0) : 0;
  const overnight = !isPassengerVehicle
    ? Math.max(0, Number(body.overnight_nights) || 0) * Number(rates.get("overnightFee") ?? 0)
    : 0;
  const extraDrops = Math.max(0, Math.min(20, Math.trunc(Number(body.extra_drops) || 0)));
  const multidropFeePerDrop = Number(
    rates.get("multidropFeePerDrop")
    ?? rates.get("multidropFee")
    ?? 50_000,
  );
  const multidropPerTrip = extraDrops * multidropFeePerDrop;
  const perTrip = base + loading + unloading + overnight + multidropPerTrip;
  const total = perTrip * tripCount;
  const estimate = {
    vehicle_type: vehicleType, distance_km: 0, distance_source: "unknown",
    price_per_km: 0, minimum_charge: base, base_price: base, base_after_minimum: base,
    surcharge_breakdown: { out_of_city: 0, inter_province: 0, inter_island: 0, total: 0 },
    extras_breakdown: {
      loading_helper: loading,
      unloading_helper: unloading,
      toll: 0,
      parking: 0,
      ferry: 0,
      waiting: 0,
      multidrop: multidropPerTrip * tripCount,
      overnight,
      urgent: 0,
      insurance: 0,
      total: (loading + unloading + overnight + multidropPerTrip) * tripCount,
    },
    service_mode: isPassengerVehicle ? "passenger" : "cargo",
    actual_costs: {
      toll: Boolean(body.include_toll),
      parking: Boolean(body.include_parking),
    },
    extra_drops: extraDrops,
    multidrop_fee_per_drop: multidropFeePerDrop,
    trip_count: tripCount, per_trip_estimate: perTrip,
    total_estimate: total,
  };
  return { has_data: true, cheapest: { vendor_id: null, vendor_name: "CST Canonical Rate", pricing_id: null, estimate }, candidates: [] };
}


async function handleTruckingEstimate(request, response, body) {
  if (request.method !== "POST") { sendError(response, 405, "Method tidak didukung."); return; }
  sendJson(response, 200, await calculateCanonicalTruckingEstimate(body));
}
async function handleTruckingBooking(request, response, user, body) {
  if (request.method !== "POST") { sendError(response, 405, "Method tidak didukung."); return; }
  const isPassengerVehicle = PASSENGER_TRUCKING_VEHICLE_IDS.has(String(body.vehicleType));
  const required = isPassengerVehicle
    ? ["vehicleType","vehicleName","areaPickup","alamatPickup","areaDelivery","alamatDelivery"]
    : ["vehicleType","vehicleName","areaPickup","alamatPickup","picPickup","hpPickup","areaDelivery","alamatDelivery","picPenerima","hpPenerima"];
  if (required.some((key) => !String(body[key] ?? "").trim())) {
    sendError(response, 400, "Data booking trucking belum lengkap.");
    return;
  }
  const tripCount = Math.max(1, Math.min(100, Math.trunc(Number(body.jumlahTrip) || 1)));
  const rawIdempotencyKey = String(body.idempotencyKey ?? "").trim();
  if (!rawIdempotencyKey || rawIdempotencyKey.length > 128) {
    sendError(response, 400, "Idempotency key booking tidak valid.");
    return;
  }
  const idempotencyKey = `trucking:${user.id}:${rawIdempotencyKey}`;
  const passengerContactName = String(user.name ?? user.email ?? "Customer").trim();
  const passengerContactPhone = String(user.phone ?? "").trim();
  const deliveryStops = normalizeTruckingDeliveryStops(body.deliveryStops, {
    requireContact: !isPassengerVehicle,
    fallbackName: passengerContactName,
    fallbackPhone: passengerContactPhone,
  });
  const addons = body.addons && typeof body.addons === "object" ? body.addons : {};
  const storedAddons = isPassengerVehicle
    ? {
        bantuanMuat: false,
        bantuanBongkar: false,
        asuransi: false,
        ferry: false,
        tol: Boolean(addons.tol),
        parkir: Boolean(addons.parkir),
        multiDrop: deliveryStops.length > 0,
        urgentDelivery: false,
        overnight: false,
        deliveryStops,
        routeOptimization: addons.routeOptimization ?? null,
        serviceMode: "passenger",
      }
    : {
        ...addons,
        parkir: false,
        multiDrop: deliveryStops.length > 0,
        deliveryStops,
        serviceMode: "cargo",
      };
  const canonicalPricing = await calculateCanonicalTruckingEstimate({
    vehicle_type: body.vehicleType,
    with_loading_helper: !isPassengerVehicle && Boolean(addons.bantuanMuat),
    with_unloading_helper: !isPassengerVehicle && Boolean(addons.bantuanBongkar),
    overnight_nights: !isPassengerVehicle && addons.overnight ? 1 : 0,
    include_toll: Boolean(addons.tol),
    include_parking: isPassengerVehicle && Boolean(addons.parkir),
    extra_drops: deliveryStops.length,
    jumlah_trip: tripCount,
  });
  const canonicalEstimate = canonicalPricing.cheapest.estimate;
  const companyIds = await getAccessibleCompanyIds(user);
  const bookingNumber = `TRK-${new Date().toISOString().slice(2,10).replaceAll("-", "")}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const result = await query(
    `insert into public.trucking_booking_requests (
       booking_number, customer_id, portal_customer_id, company_id, vehicle_type, vehicle_name,
       area_pickup, alamat_pickup, pic_pickup, hp_pickup, area_delivery, alamat_delivery,
       pic_penerima, hp_penerima, jadwal_type, tanggal_pickup, jam_pickup, jenis_barang,
       berat_kg, jumlah_koli, volume_m3, catatan, jumlah_trip, addons, estimasi_total,
       estimated_distance_km, estimated_price, pricing_breakdown, candidate_vendor_ids,
       selected_vendor_id, source, status, idempotency_key
     ) values (
       $1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,
       $22,$23::jsonb,$24,$25,$26,$27::jsonb,$28::jsonb,$29,'customer_portal','pending_review',$30
     )
     on conflict (idempotency_key) where idempotency_key is not null
     do update set updated_at=now()
     returning booking_number, status`,
    [
      bookingNumber, user.id, companyIds[0] ?? null, String(body.vehicleType), String(body.vehicleName),
      String(body.areaPickup),
      String(body.alamatPickup),
      isPassengerVehicle ? passengerContactName : String(body.picPickup),
      isPassengerVehicle ? passengerContactPhone : String(body.hpPickup),
      String(body.areaDelivery),
      String(body.alamatDelivery),
      isPassengerVehicle ? passengerContactName : String(body.picPenerima),
      isPassengerVehicle ? passengerContactPhone : String(body.hpPenerima),
      body.jadwalType === "nanti" ? "nanti" : "sekarang", body.tanggalPickup ?? null, body.jamPickup ?? null,
      isPassengerVehicle ? null : (body.jenisBarang ?? null),
      isPassengerVehicle ? null : (body.beratKg ?? null),
      isPassengerVehicle ? null : (body.jumlahKoli ?? null),
      isPassengerVehicle ? null : (body.volumeM3 ?? null),
      body.catatan ?? null, tripCount,
      JSON.stringify(storedAddons), canonicalEstimate.total_estimate,
      canonicalEstimate.distance_km ?? null, canonicalEstimate.total_estimate,
      JSON.stringify(canonicalEstimate), JSON.stringify(null),
      Number.isInteger(Number(body.selectedVendorId)) && Number(body.selectedVendorId) > 0 ? Number(body.selectedVendorId) : null,
      idempotencyKey,
    ],
  );
  await initializeTruckingLifecycleByBookingNumber(
    result.rows[0].booking_number,
    { type: "customer", id: user.id, name: user.name },
  );
  sendJson(response, 201, { bookingNumber: result.rows[0].booking_number, status: result.rows[0].status });
}

async function handleCompanyPickupAddress(request, response, user) {
  if (request.method !== "GET") {
    sendError(response, 405, "Method tidak didukung.");
    return;
  }
  const result = await query(
    `select company_name, company_address
       from public.portal_customer_profiles
      where customer_id = $1
      order by updated_at desc nulls last, id desc
      limit 1`,
    [user.id],
  );
  const row = result.rows[0] ?? {};
  sendJson(response, 200, {
    companyName: row.company_name ?? user.company ?? "",
    companyAddress: row.company_address ?? "",
    originCity: "",
    originAirport: "",
    originPort: "",
  });
}

const publicTrackingByOrder = (orderNumber) => consumePortalRateLimit(`public-tracking:order:${orderNumber}`, 15, 15 * 60 * 1000);
const publicTrackingByPeer = (peer) => consumePortalRateLimit(`public-tracking:ip:${peer}`, 1000, 15 * 60 * 1000);

async function handleLogisticCustomerRoutes(request, response, url, user, body = {}) {
  const orderNumberMatch = url.pathname.match(/^\/api\/logistic\/orders\/([^/]+)(?:\/(payment-proof|create-paylabs-link|quote-response))?$/);
  const trackMatch = url.pathname.match(/^\/api\/logistic\/orders\/track\/([^/]+)$/);

  if (request.method === "POST" && url.pathname === "/api/logistic/orders") {
    const required = ["companyName", "customerName", "email", "phone", "shipmentType", "origin", "destination"];
    if (required.some((field) => !String(body[field] ?? "").trim())) {
      sendError(response, 400, "Data order logistik belum lengkap.");
      return true;
    }
    if (String(body.email).trim().toLowerCase() !== String(user.email ?? "").trim().toLowerCase()) {
      sendError(response, 403, "Email order harus menggunakan email akun yang sedang login.");
      return true;
    }
    const companyIds = await getAccessibleCompanyIds(user);
    const items = Array.isArray(body.items) ? body.items : [];
    // Standalone Customer Portal does not yet have a canonical server quote for
    // arbitrary manual logistic items. Never persist browser-calculated money as
    // authoritative totals; commercial totals are populated by the quotation flow.
    const authoritativeSubtotal = 0;
    const authoritativeTax = 0;
    const authoritativeGrandTotal = 0;
    const result = await query(
      `insert into public.logistic_orders (
         id, order_number, company_name, customer_name, email, phone,
         shipment_type, origin, destination, commodity, cargo_description,
         gross_weight, volume_cbm, jumlah_koli, required_date, notes,
         payment_type, payment_method, nama_penerima, nomor_penerima, jam_order,
         source, subtotal, tax, grand_total, order_type, transport_mode,
         origin_district, dest_district, pickup_date, pickup_time, truck_type,
         origin_port, dest_port, weight_kg, incoterm, etd, eta, sender_name,
         portal_customer_id, company_id
       ) values (
         nextval('public.logistic_orders_id_seq'),
         concat('LOG-', to_char(clock_timestamp(), 'YYMMDD'), '-',
                lpad(currval('public.logistic_orders_id_seq')::text, 6, '0')),
         $1, $2, lower($3), $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
          $14, $15, $16, $17, $18, $19, 'customer_portal',
          coalesce($20, 0), coalesce($21, 0), coalesce($22, 0),
          coalesce($23, 'shipment'), $24, $25, $26, $27, $28, $29, $30,
          $31, $32, $33, $34, $35, $36, $37, $38
       )
       returning *`,
      [
        String(body.companyName).trim(),
        String(body.customerName).trim(),
        String(body.email).trim(),
        String(body.phone).trim(),
        String(body.shipmentType).trim(),
        String(body.origin).trim(),
        String(body.destination).trim(),
        body.commodity ? String(body.commodity) : null,
        body.cargoDescription ? String(body.cargoDescription) : null,
        body.grossWeight ?? null,
        body.volumeCbm ?? null,
        body.jumlahKoli ?? null,
        body.requiredDate ?? null,
        body.notes ? String(body.notes) : null,
        body.paymentType ?? null,
        body.paymentMethod ?? null,
        body.namaPenerima ?? null,
        body.nomorPenerima ?? null,
        body.jamOrder ?? null,
        authoritativeSubtotal,
        authoritativeTax,
        authoritativeGrandTotal,
        body.orderType ?? "shipment",
        body.transportMode ?? null,
        body.originDistrict ?? null,
        body.destDistrict ?? null,
        body.pickupDate ?? null,
        body.pickupTime ?? null,
        body.truckType ?? null,
        body.originPort ?? null,
        body.destPort ?? null,
        body.weightKg ?? null,
        body.incoterm ?? null,
        body.etd ?? null,
        body.eta ?? null,
        body.senderName ?? null,
        user.id,
        companyIds[0] ?? null,
      ],
    );
    const row = result.rows[0];
    for (const item of items) {
      if (!item || !String(item.category ?? "").trim() || !String(item.serviceName ?? "").trim()) continue;
      await query(
        `insert into public.logistic_order_items (
           order_id, category, service_name, calculator_type, input_data,
           calculation_result, subtotal, item_source, vendor_catalog_item_id,
           vendor_id, service_type, price_snapshot, calculation_input
         ) values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb)`,
        [
          row.id,
          String(item.category),
          String(item.serviceName),
          String(item.calculatorType ?? "manual"),
          JSON.stringify(item.inputData ?? {}),
          JSON.stringify(item.calculationResult ?? {}),
          0,
          item.itemSource ?? "manual",
          item.vendorCatalogItemId ?? null,
          item.vendorId ?? null,
          item.serviceType ?? null,
          JSON.stringify(item.priceSnapshot ?? null),
          JSON.stringify(item.calculationInput ?? item.templateSnapshot ?? null),
        ],
      );
    }
    sendJson(response, 201, await logisticOrderResponse(row, await getLogisticItems(row.id)));
    return true;
  }

  if (request.method === "GET" && orderNumberMatch && !orderNumberMatch[2]) {
    const row = await getOwnedLogisticOrder(user, decodeURIComponent(orderNumberMatch[1]));
    if (!row) {
      sendError(response, 404, "Order logistik tidak ditemukan.");
      return true;
    }
    sendJson(response, 200, await logisticOrderResponse(row, await getLogisticItems(row.id)));
    return true;
  }

  if (request.method === "POST" && orderNumberMatch?.[2] === "quote-response") {
    const orderNumber = decodeURIComponent(orderNumberMatch[1]);
    const row = await getOwnedLogisticOrder(user, orderNumber);
    if (!row) {
      sendError(response, 404, "Order logistik tidak ditemukan.");
      return true;
    }
    if (row.customer_quote_status !== "pending_customer_approval" || Number(row.final_selling_price ?? row.final_price ?? 0) <= 0) {
      sendError(response, 409, "Quotation ini tidak sedang menunggu persetujuan customer.");
      return true;
    }
    const approved = body?.approved === true;
    const note = String(body?.note ?? "").trim() || null;
    if (!approved && !note) {
      sendError(response, 400, "Alasan revisi quotation wajib diisi.");
      return true;
    }
    const companyIds = await getAccessibleCompanyIds(user);
    const updated = await query(
      `update public.logistic_orders
          set customer_quote_status=$1,
              customer_confirm_status=$1,
              customer_confirmed_at=case when $1='approved' then now() else customer_confirmed_at end,
              admin_approval_status=case when $1='approved' then 'approved' else 'revision_requested' end,
              operational_status=case when $1='approved' then coalesce(operational_status,'confirmed') else operational_status end,
              quote_notes=case
                when $1='revision_requested' then concat_ws(E'\\n', quote_notes, 'Customer revision: ' || $2)
                else quote_notes
              end,
              updated_at=now()
        where id=$3
          and customer_quote_status='pending_customer_approval'
          and coalesce(final_selling_price,final_price,0)=$7
          and approved_quote_id is not distinct from $8
          and ${tenantScopeSql({emails:["email"],customerParam:4,emailParam:5,companyParam:6})}
        returning *`,
      [approved ? "approved" : "revision_requested", note, row.id, user.id, user.email, companyIds, row.final_selling_price ?? row.final_price ?? 0, row.approved_quote_id ?? null],
    );
    if (!updated.rowCount) {
      sendError(response, 409, "Quotation atau hak akses berubah. Muat ulang sebelum merespons.");
      return true;
    }
    await query(
      `insert into public.portal_customer_notifications
         (portal_customer_id,event_key,type,title,message,payload,is_read,created_at)
       select id,$1,$2,$3,$4,$5::jsonb,false,now()
         from public.portal_customers
        where role='admin'
       on conflict (portal_customer_id,event_key) do nothing`,
      [
        `logistic:quote-response:${row.id}:${approved ? "approved" : "revision"}`,
        approved ? "logistic_quote_approved" : "logistic_quote_revision_requested",
        approved ? "Quotation logistic disetujui customer" : "Customer meminta revisi quotation",
        approved
          ? `${row.order_number} telah menyetujui quotation.`
          : `${row.order_number} meminta revisi quotation: ${note}`,
        JSON.stringify({ orderNumber: row.order_number, approved, note }),
      ],
    ).catch(() => {});
    sendJson(response, 200, await logisticOrderResponse(updated.rows[0], await getLogisticItems(row.id)));
    return true;
  }

  if (request.method === "PATCH" && orderNumberMatch?.[2] === "payment-proof") {
    const orderNumber = decodeURIComponent(orderNumberMatch[1]);
    const initial = await getOwnedLogisticOrder(user, orderNumber);
    if (!initial) { sendError(response, 404, "Order logistik tidak ditemukan."); return true; }
    const proofUrl = String(body.proofUrl ?? "").trim();
    const client = await pool.connect();
    let saved;
    try {
      const db = client.query.bind(client);
      await db("begin");
      // Match the Paylabs reservation lock; do not expire a gateway payment locally.
      await db("select pg_advisory_xact_lock($1,$2)", [481519, Number(initial.id)]);
      const companyIds = await getAccessibleCompanyIds(user, db, true);
      const row = (await db(
        `select * from public.logistic_orders where id=$1 and
           ${tenantScopeSql({emails:["email"],customerParam:2,emailParam:3,companyParam:4})}
         for update`, [initial.id, user.id, user.email, companyIds],
      )).rows[0];
      const reject = (statusCode, message) => { throw Object.assign(new Error(message), {statusCode}); };
      if (!row) reject(404, "Order logistik tidak ditemukan.");
      if (row.customer_quote_status !== "approved") reject(409, "Quotation harus disetujui sebelum mengunggah bukti pembayaran.");
      if (row.payment_status === "paid" || row.payment_status === "proof_submitted") reject(409, "Pembayaran sudah diterima atau menunggu verifikasi.");
      const expectedScope = row.company_id == null ? "unassigned" : `company-${Number(row.company_id)}`;
      const parts = proofUrl.split("/");
      if (Number(row.portal_customer_id) !== Number(user.id) ||
          !validCustomerDocumentPath(proofUrl, {customerId:Number(user.id), companyIds}) ||
          parts.length !== 6 || parts[2] !== expectedScope || parts[4] !== "order-documents") {
        reject(400, "Object path bukti pembayaran tidak valid.");
      }
      const pending = await db(
        `select 1 from public.mkt_gateway_payments
          where ref_kind='logistic'::payment_ref_kind and ref_id=$1
            and provider='paylabs'::payment_provider
            and status in ('pending'::payment_status,'paid'::payment_status)
          limit 1`, [row.id],
      );
      if (pending.rowCount) reject(409, "Pembayaran gateway memerlukan rekonsiliasi sebelum transfer manual.");
      saved = (await db(
        `update public.logistic_orders
            set payment_proof_url=$1,payment_status='proof_submitted',updated_at=now()
          where id=$2 returning *`, [proofUrl, row.id],
      )).rows[0];
      if (!saved) reject(409,"Order berubah. Muat ulang sebelum mencoba kembali.");
      await db("commit");
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    sendJson(response, 200, await logisticOrderResponse(saved, await getLogisticItems(saved.id)));
    return true;
  }

  if (request.method === "POST" && orderNumberMatch?.[2] === "create-paylabs-link") {
    const row = await getOwnedLogisticOrder(user, decodeURIComponent(orderNumberMatch[1]));
    if (!row) {
      sendError(response, 404, "Order logistik tidak ditemukan.");
      return true;
    }
    if (row.customer_quote_status !== "approved") {
      sendError(response, 409, "Quotation harus disetujui sebelum membuat pembayaran Paylabs.");
      return true;
    }
    const result = await createLogisticPaylabsLink({
      order: row,
      request,
      requestedMethod: body?.paymentMethod ?? null,
      customerName: row.customer_name ?? user.name,
      customerPhone: row.phone ?? user.phone,
    });
    sendJson(response, 200, {
      paymentUrl: result.payment?.paymentUrl ?? null,
      amount: Number(result.payment?.amount ?? row.final_selling_price ?? row.final_price ?? row.grand_total ?? 0),
      expiredAt: result.payment?.expiredAt ?? null,
      configured: true,
      reused: Boolean(result.reused),
      sandboxMode: Boolean(result.sandboxMode),
    });
    return true;
  }

  if (request.method === "GET" && trackMatch) {
    const orderNumber = decodeURIComponent(trackMatch[1]);
    const providedPhone = String(url.searchParams.get("phone") ?? "").replace(/\D/g, "");
    const sessionRow = user ? await getOwnedLogisticOrder(user, orderNumber) : null;
    if (!sessionRow) {
      if (!providedPhone) {
        sendJson(response, 403, {
          message: "Verifikasi empat digit terakhir nomor telepon diperlukan.",
          requiresPhoneVerification: true,
        });
        return true;
      }
      if (!/^\d{4}$/.test(providedPhone)) {
        sendError(response, 400, "Masukkan empat digit terakhir nomor telepon.");
        return true;
      }
      // Do not rely solely on caller-provided forwarded IP headers for a public verifier.
      if (!await publicTrackingByPeer(trustedRateLimitPeer(request)) ||
          !await publicTrackingByOrder(orderNumber)) {
        sendError(response, 429, "Terlalu banyak percobaan pelacakan. Coba lagi nanti.");
        return true;
      }
    }
    const result = sessionRow
      ? { rows: [sessionRow] }
      : await query(
        `select * from public.logistic_orders
          where order_number = $1
            and right(regexp_replace(phone, '[^0-9]', '', 'g'), 4) = $2
          limit 1`,
        [orderNumber, providedPhone],
      );
    const row = result.rows[0];
    if (!row) {
      if (!providedPhone) {
        sendJson(response, 403, {
          message: "Verifikasi empat digit terakhir nomor telepon diperlukan.",
          requiresPhoneVerification: true,
        });
      } else {
        sendError(response, 404, "Order tidak ditemukan.");
      }
      return true;
    }
    const isAuthenticatedOwner = Boolean(sessionRow);
    const [items, updates, progress, invoice] = await Promise.all([
      getLogisticItems(row.id),
      query(
        `select id, status, notes, actor_type, actor_name, created_at
           from public.order_updates
          where order_id = $1 and is_public = true
          order by created_at, id`,
        [row.id],
      ),
      query(
        `select id, status, notes, updated_by, created_at, photo_url
           from public.order_tracking_progress
          where order_id = $1 and is_public = true
          order by created_at, id`,
        [row.id],
      ),
      query(
        `select payment_proof_token, invoice_number, grand_total, due_date,
                payment_status, status, confirmed_at, created_at
           from public.sales_documents
          where logistic_order_id = $1
          order by created_at desc
          limit 20`,
        [row.id],
      ),
    ]);
    const trackingBase = isAuthenticatedOwner
      ? await logisticOrderResponse(row, items)
      : {
          id: Number(row.id),
          orderNumber: row.order_number,
          shipmentType: row.shipment_type ?? null,
          transportMode: row.transport_mode ?? null,
          status: row.status,
          requiredDate: row.required_date ?? null,
          pickupDate: row.pickup_date ?? null,
          etd: row.etd ?? null,
          eta: row.eta ?? null,
          createdAt: row.created_at,
          updatedAt: row.updated_at ?? row.created_at,
        };
    sendJson(response, 200, {
      ...trackingBase,
      orderNumber: row.order_number,
      driverJob: null,
      rfqQuote: null,
      orderUpdates: updates.rows.map((item) => ({
        id: Number(item.id),
        status: item.status ?? null,
        notes: item.notes ?? null,
        actorType: item.actor_type,
        actorName: item.actor_name ?? null,
        createdAt: item.created_at,
      })),
      progressEvents: progress.rows.map((item) => ({
        id: Number(item.id),
        status: item.status,
        notes: item.notes ?? null,
        updatedBy: item.updated_by,
        createdAt: item.created_at,
        photoUrl: isAuthenticatedOwner ? (item.photo_url ?? null) : null,
      })),
      podSubmissions: [],
      invoiceLinks: invoice.rows.map((item) => ({
        token: isAuthenticatedOwner ? item.payment_proof_token : null,
        invoiceNumber: item.invoice_number ?? null,
        grandTotal: isAuthenticatedOwner && item.grand_total != null ? Number(item.grand_total) : null,
        dueDate: item.due_date ?? null,
        paymentStatus: item.payment_status,
        status: item.status ?? null,
        confirmedAt: item.confirmed_at ?? null,
        createdAt: item.created_at,
      })),
    });
    return true;
  }

  return false;
}

async function handleMarketplaceRfqs(request, response, url) {
  const user = await requireUser(request, response);
  if (!user) return;
  const companyIds = await getAccessibleCompanyIds(user);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 200), 1), 200);
  const result = await query(
    `select r.id as rfq_id, r.rfq_number, r.status as rfq_status,
            r.approval_status, r.approval_requested_at, r.approval_resolved_at,
            r.buyer_name, r.buyer_email, r.buyer_company,
            r.buyer_approval_level, r.notes, r.required_delivery_date,
            r.created_at, a.id as pending_approval_id, a.approver_level,
            a.status as pending_approval_status, a.requested_at,
            a.response_notes
       from public.mkt_rfqs r
       left join lateral (
         select id, approver_level, status, requested_at, response_notes
           from public.mkt_rfq_approvals
          where rfq_id = r.id
          order by requested_at desc
          limit 1
       ) a on true
      where ${portalOwnerPredicate("r", "buyer_email")}
      order by r.created_at desc
      limit $4`,
    [user.id, user.email, companyIds, limit],
  );
  sendJson(response, 200, {
    ok: true,
    data: result.rows.map((row) => ({
      rfqId: Number(row.rfq_id),
      rfqNumber: row.rfq_number,
      rfqStatus: row.rfq_status,
      approvalStatus: row.approval_status,
      approvalRequestedAt: row.approval_requested_at,
      approvalResolvedAt: row.approval_resolved_at,
      buyerName: row.buyer_name,
      buyerEmail: row.buyer_email,
      buyerCompany: row.buyer_company,
      buyerApprovalLevel: row.buyer_approval_level,
      notes: row.notes,
      requiredDeliveryDate: row.required_delivery_date,
      createdAt: row.created_at,
      pendingApproval: row.pending_approval_id
        ? {
            id: Number(row.pending_approval_id),
            approverLevel: row.approver_level,
            status: row.pending_approval_status,
            requestedAt: row.requested_at,
            responseNotes: row.response_notes,
          }
        : null,
    })),
    count: result.rowCount,
  });
}

async function handleMarketplaceRfqDetail(request, response, rfqId) {
  const user = await requireUser(request, response);
  if (!user) return;
  const companyIds = await getAccessibleCompanyIds(user);
  const result = await query(
    `select r.id, r.rfq_number, r.status, r.approval_status, r.buyer_name,
            r.buyer_email, r.buyer_company, r.notes, r.required_delivery_date,
            r.delivery_address, r.destination_place_id, r.destination_lat,
            r.destination_lng, r.created_at, r.winner_selected_at,
            r.proposed_quote_id, a.id as pending_approval_id, a.status as pending_approval_status,
            a.requested_at, a.response_notes
       from public.mkt_rfqs r
       left join lateral (
         select id, status, requested_at, response_notes
           from public.mkt_rfq_approvals
          where rfq_id = r.id
          order by requested_at desc
          limit 1
       ) a on true
      where r.id = $4
        and ${portalOwnerPredicate("r", "buyer_email")}
      limit 1`,
    [user.id, user.email, companyIds, rfqId],
  );
  const row = result.rows[0];
  if (!row) {
    sendError(response, 404, "RFQ not found.");
    return;
  }
  sendJson(response, 200, {
    ok: true,
    data: {
      id: Number(row.id),
      rfq_number: row.rfq_number,
      status: row.status,
      approval_status: row.approval_status,
      buyer_name: row.buyer_name,
      buyer_email: row.buyer_email,
      buyer_company: row.buyer_company,
      notes: row.notes,
      required_delivery_date: row.required_delivery_date,
      delivery_address: row.delivery_address,
      destination_place_id: row.destination_place_id,
      destination_lat: row.destination_lat,
      destination_lng: row.destination_lng,
      created_at: row.created_at,
      winner_selected_at: row.winner_selected_at,
      proposed_quote_id: row.proposed_quote_id,
      pendingApproval: row.pending_approval_id
        ? {
            id: Number(row.pending_approval_id),
            status: row.pending_approval_status,
            requestedAt: row.requested_at,
            responseNotes: row.response_notes,
          }
        : null,
    },
  });
}

async function handleNotifications(request, response) {
  const user = await requireUser(request, response);
  if (!user) return;

  const notificationAudience = user.role === "admin" ? "admin" : "customer";
  const result = await query(
    `select id, event_key, type, title, message, payload, is_read, created_at
       from public.portal_customer_notifications
      where portal_customer_id = $1
        and coalesce(payload->>'audience', 'customer') = $2
      order by created_at desc
      limit 50`,
    [user.id, notificationAudience],
  );
  const items = result.rows.map((row) => ({
    ...(() => {
      const rawPayload = row.payload ?? {};
      const resourceId = rawPayload.resourceId
        ?? rawPayload.poId
        ?? rawPayload.invoiceId
        ?? rawPayload.rfq_id
        ?? null;
      const resourceType = rawPayload.resourceType
        ?? (rawPayload.poId ? "purchase_order" : rawPayload.invoiceId ? "invoice" : rawPayload.rfq_id ? "rfq" : null);
      const link = rawPayload.link
        ?? (resourceType === "purchase_order" && resourceId
          ? `/marketplace/my-purchase-orders/${Number(resourceId)}`
          : resourceType === "rfq" && resourceId
            ? `/marketplace/my-rfqs/${Number(resourceId)}`
            : resourceType === "invoice" ? "/portal-invoice" : null);
      return {
        id: row.id,
        eventKey: row.event_key ?? `${row.type}:${resourceType ?? "notification"}:${resourceId ?? row.id}:${row.id}`,
        type: row.type,
        title: row.title,
        message: row.message,
        payload: {
          ...rawPayload,
          audience: rawPayload.audience ?? "customer",
          resourceType,
          resourceId: resourceId == null ? null : Number(resourceId),
          link,
          url: rawPayload.url ?? link,
        },
        isRead: row.is_read,
        createdAt: row.created_at,
      };
    })(),
  }));
  sendJson(response, 200, {
    items,
    unreadCount: items.filter((item) => !item.isRead).length,
  });
}

async function handleMarkNotificationRead(request, response, user, id) {
  if (!Number.isInteger(id)) {
    sendError(response, 400, "Invalid notification id.");
    return;
  }
  await query(
    `update public.portal_customer_notifications
        set is_read = true, read_at = now()
      where id = $1 and portal_customer_id = $2`,
    [id, user.id],
  );
  sendEmpty(response, 204);
}

async function handleMarkAllNotificationsRead(response, user) {
  await query(
    `update public.portal_customer_notifications
        set is_read = true, read_at = now()
      where portal_customer_id = $1 and is_read = false`,
    [user.id],
  );
  sendEmpty(response, 204);
}

async function handleNotificationEvents(request, response) {
  const user = await requireUser(request, response);
  if (!user) return;

  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  response.write(`event: connected\ndata: ${JSON.stringify({ service: "customer-portal-api" })}\n\n`);
  const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 20_000);
  request.on("close", () => clearInterval(heartbeat));
}

function handlePublicEvents(request, response) {
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  response.write(`event: connected\ndata: ${JSON.stringify({ service: "customer-portal-api" })}\n\n`);
  const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 20_000);
  request.on("close", () => clearInterval(heartbeat));
}

function handleUsdIdrRate(response) {
  sendJson(response, 200, { rate: 16_300, source: "customer-portal-default" });
}

async function handleServices(response) {
  const result = await query(
    `select id, service_code, service_name, category, description, base_price,
            currency, estimated_days, sla_hours, is_active
       from public.service_catalog
      where is_active = true
      order by category nulls last, service_name`,
  );
  // This endpoint is consumed by both the public catalog and the admin
  // catalog. Keep the response as an array, matching /api/portal/products
  // and the generated portal client contract.
  sendJson(response, 200, result.rows.map((row) => ({
    id: row.id,
    code: row.service_code,
    name: row.service_name,
    category: row.category,
    categories: row.category ? [row.category] : [],
    description: row.description,
    price: row.base_price == null ? 0 : Number(row.base_price),
    basePrice: row.base_price == null ? null : Number(row.base_price),
    currency: row.currency,
    estimatedDays: row.estimated_days,
    slaHours: row.sla_hours,
    isActive: row.is_active,
    imageUrl: null,
    mediaItems: [],
  })));
}

function parseJson(value, fallback) {
  if (value == null) return fallback;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function catalogCategory(row) {
  if (row.category_key) return String(row.category_key).toLowerCase();
  const value = `${row.kategori ?? ""} ${row.subcategory ?? ""} ${row.name ?? ""}`.toLowerCase();
  const aliases = [
    ["coffee", ["coffee", "kopi", "arabica", "gayo"]],
    ["furniture", ["furniture", "kursi", "meja"]],
    ["sea_freight", ["sea freight", "ocean freight", "freight laut", "fcl", "lcl"]],
    ["air_freight", ["air freight", "freight udara", "cargo udara"]],
    ["fresh_vegetable", ["sayuran", "bawang", "cabai"]],
    ["rice", ["beras", "rice"]],
    ["frozen_food", ["frozen"]],
  ];
  return aliases.find(([, terms]) => terms.some((term) => value.includes(term)))?.[0] ?? null;
}

function mediaFromRow(row) {
  const raw = parseJson(row.media_assets, []);
  const assets = Array.isArray(raw) ? raw : [];
  const media = assets
    .map((asset) => ({
      asset,
      url: asset && typeof asset.url === "string" ? canonicalPublicAssetUrl(asset.url) : null,
    }))
    .filter(({ asset, url }) => asset && url)
    .map(({ asset, url }, index) => {
      const isInternalVendor = Boolean(row.is_internal_vendor);
      return {
        id: index + 1,
        vendorCatalogItemId: row.id,
        vendorId: isInternalVendor ? (row.vendor_id ?? null) : null,
        mediaType: asset.type === "video" ? "video" : "image",
        fileUrl: url,
        thumbnailUrl: canonicalPublicAssetUrl(asset.thumbnailUrl),
        externalUrl: isInternalVendor ? (asset.externalUrl ?? null) : null,
        title: isInternalVendor ? (asset.title ?? null) : null,
        description: isInternalVendor ? (asset.description ?? null) : null,
        sortOrder: Number(asset.sortOrder ?? index),
        isPrimary: Boolean(asset.isPrimary) || index === 0,
        isActive: true,
        visibility: asset.visibility ?? "public",
        originalFilename: isInternalVendor ? (asset.originalFilename ?? null) : null,
      };
    });
  const primary = media.find((asset) => asset.mediaType === "image" && asset.isPrimary)
    ?? media.find((asset) => asset.mediaType === "image")
    ?? null;
  return {
    media,
    primaryImageUrl: primary?.fileUrl ?? null,
    hasVideo: media.some((asset) => asset.mediaType === "video"),
  };
}

const PUBLIC_MARKETPLACE_SELLER_NAME = "PT Cahaya Sejati Teknologi";

function mapCatalogItem(row) {
  const media = mediaFromRow(row);
  const isInternalVendor = Boolean(row.is_internal_vendor);
  return {
    id: row.id,
    // External vendor ownership remains server-side only. Customer Portal must
    // not expose either the supplier id or a replacement seller identity.
    vendorId: isInternalVendor ? Number(row.vendor_id ?? 0) : 0,
    vendorName: isInternalVendor ? (row.vendor_name ?? null) : null,
    isInternalVendor,
    templateKind: row.template_kind ?? row.type ?? null,
    categoryKey: catalogCategory(row),
    serviceType: row.service_type ?? null,
    templateId: row.template_id ?? null,
    templateSnapshot: parseJson(row.template_snapshot, null),
    name: row.name,
    description: row.description || null,
    kategori: row.kategori ?? null,
    subcategory: row.subcategory ?? null,
    specValues: parseJson(row.spec_values, null),
    priceSell: row.price_sell == null ? null : Number(row.price_sell),
    currency: row.currency ?? "IDR",
    unit: row.unit ?? null,
    moq: row.moq == null ? null : Number(row.moq),
    stockStatus: row.stock_status ?? null,
    stockQty: row.stock_qty == null ? null : Number(row.stock_qty),
    leadTime: row.lead_time ?? null,
    location: isInternalVendor ? (row.location ?? null) : null,
    origin: row.origin ?? null,
    validityDate: row.validity_date ?? null,
    isFeatured: Boolean(row.is_featured),
    documents: isInternalVendor ? parseJson(row.documents, []) : [],
    publishedAt: row.published_at ?? null,
    sortOrder: Number(row.sort_order ?? 0),
    media: media.media,
    primaryImageUrl: media.primaryImageUrl,
    hasVideo: media.hasVideo,
  };
}

async function getPublishedCatalogItems({ requirePublishedStatus = true, type = "product" } = {}) {
  const statusClause = requirePublishedStatus ? "and status = 'published'" : "";
  const result = await query(
    `select id, vendor_id, vendor_name, type, name, description, unit, kategori, subcategory,
            template_kind, category_key, service_type, template_id, template_snapshot,
            spec_values, price_sell, currency, stock_status, stock_qty, moq, lead_time,
            validity_date, location, origin, documents, published_at, sort_order,
            media_assets, is_featured, featured_until, is_internal_vendor
       from public.vendor_catalog_items
      where ($1::text is null or type = $1)
        and is_active = true
        and is_published = true
        ${statusClause}
      order by sort_order asc, published_at desc nulls last, id desc`,
    [type],
  );
  return result.rows;
}

async function handlePublicProducts(response) {
  const result = await query(
    `select id, name, description, price, unit, unit_options, subcategory,
            image_url, media_items, item_type, weight_kg, length_cm, width_cm,
            height_cm, goods_type, currency_code
       from public.products
      where is_active = true and item_type <> 'jasa'
      order by id`,
  );
  sendJson(response, 200, result.rows.map((row) => {
    const mediaItems = parseJson(row.media_items, []);
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? null,
      price: Number(row.price ?? 0),
      unit: row.unit ?? "pcs",
      unitOptions: Array.isArray(parseJson(row.unit_options, [])) ? parseJson(row.unit_options, []) : [],
      subcategory: row.subcategory ?? null,
      imageUrl: row.image_url ?? null,
      mediaItems: Array.isArray(mediaItems) ? mediaItems : [],
      categories: [row.subcategory, row.item_type].filter(Boolean),
      weightKg: row.weight_kg == null ? null : Number(row.weight_kg),
      lengthCm: row.length_cm == null ? null : Number(row.length_cm),
      widthCm: row.width_cm == null ? null : Number(row.width_cm),
      heightCm: row.height_cm == null ? null : Number(row.height_cm),
      goodsType: row.goods_type ?? null,
      currencyCode: row.currency_code ?? "IDR",
    };
  }));
}

async function handleMarketplace(response, url) {
  const search = (url.searchParams.get("q") ?? "").trim().toLowerCase();
  const category = (url.searchParams.get("category") ?? "").trim().toLowerCase();
  const requestedKind = (url.searchParams.get("kind") ?? "product").trim().toLowerCase();
  const kind = requestedKind === "service" ? "service" : "product";
  const rows = await getPublishedCatalogItems({ type: kind });
  const items = rows
    .map(mapCatalogItem)
    .filter((item) => {
      if (category && category !== "all" && item.categoryKey !== category) return false;
      if (!search) return true;
      return `${item.name} ${item.description ?? ""} ${item.kategori ?? ""} ${item.subcategory ?? ""}`
        .toLowerCase()
        .includes(search);
    });
  sendJson(response, 200, items);
}

async function handleMarketplaceItem(response, itemId) {
  const id = Number(itemId);
  if (!Number.isInteger(id) || id <= 0) {
    sendError(response, 404, "Item tidak ditemukan atau belum dipublikasikan.");
    return;
  }

  const rows = await getPublishedCatalogItems({ requirePublishedStatus: false, type: null });
  const item = rows.find((row) => Number(row.id) === id);
  if (!item) {
    sendError(response, 404, "Item tidak ditemukan atau belum dipublikasikan.");
    return;
  }

  sendJson(response, 200, mapCatalogItem(item));
}

async function handleMarketplaceFeatured(response, url) {
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 6), 1), 24);
  // Admin activation uses the same public visibility flags as the catalog
  // manager. Do not add a second status gate here: legacy rows can be
  // published through is_published while their denormalized status is stale.
  const rows = await getPublishedCatalogItems({ requirePublishedStatus: false });
  const items = rows
    .filter((row) => row.is_featured)
    .slice(0, limit)
    .map((row) => {
      const item = mapCatalogItem(row);
      return {
        id: item.id,
        vendorId: item.vendorId,
        vendorName: item.vendorName,
        isInternalVendor: item.isInternalVendor,
        name: item.name,
        imageUrl: item.primaryImageUrl,
        isFeatured: true,
      };
    });
  sendJson(response, 200, items);
}


async function handlePortalCompany(response) {
  const result = await query(
    `select company_name, company_phone, company_address, company_email, logo_url
       from public.company_settings
      where company_id = 'default'
      order by updated_at desc nulls last, id desc
      limit 1`,
  );
  const row = result.rows[0] ?? {};
  sendJson(response, 200, {
    // Public portal branding is intentionally independent from the internal
    // company_settings short name (for example "PT CST").
    name: process.env.PORTAL_PUBLIC_COMPANY_NAME?.trim() || "B2B Marketplace and Logistic",
    tagline: null,
    logoUrl: canonicalPublicAssetUrl(row.logo_url) ?? row.logo_url ?? null,
    address: row.company_address ?? null,
    email: row.company_email ?? null,
    phone: row.company_phone ?? null,
  });
}

async function handleVendorPublicProfile(response, vendorIdValue) {
  const vendorId = Number(vendorIdValue);
  if (!Number.isInteger(vendorId) || vendorId <= 0) {
    sendError(response, 404, "Vendor tidak ditemukan.");
    return;
  }

  const [vendorResult, performanceResult, countResult] = await Promise.all([
    query(
      `select id, name, logo, logo_url, address, office_address, factory_address,
              warehouse_address, service_type, country, created_at,
              coalesce(is_internal_vendor, false) as is_internal_vendor
         from public.suppliers
        where id = $1
          and coalesce(is_active, true) = true
        limit 1`,
      [vendorId],
    ),
    query(
      `select total_orders, completed_orders,
              coalesce(ontime_percentage, on_time_rate) as ontime_percentage,
              average_response_minutes, avg_response_hours, customer_rating,
              vendor_grade, score, last_calculated_at
         from public.vendor_performance
        where vendor_id = $1 or supplier_id = $1
        order by last_calculated_at desc nulls last, updated_at desc nulls last, id desc
        limit 1`,
      [vendorId],
    ),
    query(
      `select
          count(*) filter (where type = 'product')::int as product_count,
          count(*) filter (where type <> 'product')::int as service_count
         from public.vendor_catalog_items
        where vendor_id = $1
          and is_active = true
          and is_published = true`,
      [vendorId],
    ),
  ]);

  const vendor = vendorResult.rows[0];
  if (!vendor) {
    sendError(response, 404, "Vendor tidak ditemukan.");
    return;
  }
  if (!Boolean(vendor.is_internal_vendor)) {
    const company = (await query(
      `select company_address, logo_url
         from public.company_settings
        where company_id = 'default'
        order by updated_at desc nulls last, id desc
        limit 1`,
    )).rows[0] ?? {};
    sendJson(response, 200, {
      vendor: {
        id: 0,
        name: PUBLIC_MARKETPLACE_SELLER_NAME,
        logo: canonicalPublicAssetUrl(company.logo_url) ?? company.logo_url ?? null,
        location: company.company_address ?? null,
        serviceType: "marketplace",
        country: "Indonesia",
        createdAt: null,
      },
      performance: null,
      productCount: 0,
      serviceCount: 0,
      isInternalVendor: false,
    });
    return;
  }

  const performance = performanceResult.rows[0] ?? null;
  const counts = countResult.rows[0] ?? {};

  sendJson(response, 200, {
    vendor: {
      id: Number(vendor.id),
      name: vendor.name,
      logo: canonicalPublicAssetUrl(vendor.logo_url) ?? vendor.logo_url ?? vendor.logo ?? null,
      location: vendor.office_address ?? vendor.address ?? vendor.factory_address ?? vendor.warehouse_address ?? null,
      serviceType: vendor.service_type ?? null,
      country: vendor.country ?? null,
      createdAt: vendor.created_at ?? null,
    },
    performance: performance ? {
      totalOrders: Number(performance.total_orders ?? 0),
      completedOrders: Number(performance.completed_orders ?? 0),
      ontimePercentage: performance.ontime_percentage == null ? null : Number(performance.ontime_percentage),
      avgResponseHours: performance.avg_response_hours == null ? null : Number(performance.avg_response_hours),
      averageResponseMinutes: performance.average_response_minutes == null ? null : Number(performance.average_response_minutes),
      customerRating: performance.customer_rating == null ? null : Number(performance.customer_rating),
      vendorGrade: performance.vendor_grade ?? null,
      score: performance.score == null ? null : Number(performance.score),
      lastCalculatedAt: performance.last_calculated_at ?? null,
    } : null,
    productCount: Number(counts.product_count ?? 0),
    serviceCount: Number(counts.service_count ?? 0),
    isInternalVendor: true,
  });
}

function marketplaceProvince(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  const parts = value.split(",").map((part) => part.trim()).filter(Boolean);
  return (parts.at(-1) ?? value).toLowerCase();
}

async function handleMarketplaceRecommendations(response, itemIdValue, mode) {
  const itemId = Number(itemIdValue);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    sendError(response, 404, "Item tidak ditemukan atau belum dipublikasikan.");
    return;
  }

  const rows = await getPublishedCatalogItems();
  const current = rows.find((row) => Number(row.id) === itemId);
  if (!current) {
    sendError(response, 404, "Item tidak ditemukan atau belum dipublikasikan.");
    return;
  }

  const currentCategory = catalogCategory(current);
  const currentProvince = marketplaceProvince(current.location);
  const items = rows
    .filter((row) => Number(row.id) !== itemId)
    .filter((row) => {
      if (mode === "related") return Number(row.vendor_id) === Number(current.vendor_id);
      if (mode === "similar") return Boolean(currentCategory) && catalogCategory(row) === currentCategory;
      if (mode === "same-province") {
        return Boolean(currentProvince)
          && marketplaceProvince(row.location) === currentProvince
          && Number(row.vendor_id) !== Number(current.vendor_id);
      }
      return false;
    })
    .slice(0, 8)
    .map(mapCatalogItem);

  sendJson(response, 200, items);
}

async function handleMarketplaceStats(response) {
  const result = await query(
    `select count(*)::int as item_count,
            count(distinct vendor_id)::int as vendor_count,
            count(distinct coalesce(category_key, kategori))::int as category_count
       from public.vendor_catalog_items
      where type = 'product'
        and is_active = true
        and is_published = true
        and status = 'published'`,
  );
  const row = result.rows[0] ?? {};
  sendJson(response, 200, {
    itemCount: Number(row.item_count ?? 0),
    vendorCount: Number(row.vendor_count ?? 0),
    categoryCount: Number(row.category_count ?? 0),
  });
}

async function handleMarketplaceCategories(response) {
  const rows = await getPublishedCatalogItems();
  sendJson(response, 200, [...new Set(rows.map(catalogCategory).filter(Boolean))]);
}

async function route(request, response) {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const { pathname } = url;
  enforceRequestPolicy(request);
  for (const [name, value] of Object.entries(corsHeaders(request))) {
    response.setHeader(name, value);
  }

  const runtimeExemptApi = new Set([
    "/api/healthz",
    "/api/readyz",
    "/api/portal/release-info",
  ]);
  if (
    pathname.startsWith("/api/")
    && request.method !== "OPTIONS"
    && !runtimeExemptApi.has(pathname)
    && runtimeState !== "ready"
  ) {
    sendJson(response, 503, {
      message: "Customer Portal sedang menyiapkan layanan. Silakan coba lagi sebentar.",
      service: "customer-portal-api",
      runtimeState,
      retryAfterSeconds: 3,
      releaseId: process.env.PORTAL_RELEASE_ID ?? "local-development",
    }, { "Retry-After": "3" });
    return;
  }

  if (pathname === "/api/internal/bizportal-marketplace/action") {
    await handleBizPortalActionBridge({request,response,sendJson});
    return;
  }

  if (pathname.startsWith("/api/places/")) {
    const body = pathname === "/api/places/optimize-route" && request.method === "POST"
      ? await readJson(request)
      : {};
    await handleGoogleMapsRoute({ request, response, url, sendJson, body });
    return;
  }

  if (request.method === "GET" && pathname === "/api/healthz") {
    await handleHealth(response);
    return;
  }
  if (request.method === "GET" && pathname === "/api/readyz") {
    await handleReadiness(response);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/release-info") {
    sendJson(response, 200, {
      release: "canonical-services-v1",
      releaseId: process.env.PORTAL_RELEASE_ID ?? "local-development",
      service: "customer-portal-api",
    });
    return;
  }
  if (request.method === "OPTIONS") {
    sendEmpty(response, 204, {
      Allow: "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, Idempotency-Key",
      "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      ...corsHeaders(request),
    });
    return;
  }

  const legacyLink = matchLegacyPublicLink(pathname);
  if (legacyLink) {
    const admitted = await consumePortalRateLimit(`legacy-${legacyLink.family}:ip:${trustedRateLimitPeer(request)}`, 60, 15 * 60 * 1000);
    if (!admitted) {
      sendJson(response, 429, { error: "Terlalu banyak percobaan. Silakan coba lagi nanti." });
      return;
    }
    const handler = legacyLink.family === "purchase-mini" ? handleLegacyPurchaseMini : legacyLink.family === "customer-data" ? handleLegacyCustomerData : handleLegacyPublicLink;
    const outcome = await handler({
      pool, ...legacyLink, method: request.method,
      body: request.method === "POST" ? await readJson(request) : undefined,
      configuredOrigin: process.env.CUSTOMER_PORTAL_PUBLIC_URL,
    });
    sendJson(response, outcome.status, outcome.value, { "Referrer-Policy": "no-referrer" });
    return;
  }

  if (pathname === "/api/payments/paylabs/webhook") {
    if (request.method !== "POST") {
      sendError(response, 405, "Method not allowed.");
      return;
    }
    const raw = await readRawBody(request);
    const rawBodyText = raw?.toString("utf8") ?? "{}";
    let body;
    try {
      body = JSON.parse(rawBodyText || "{}");
    } catch {
      sendJson(response, 400, { errCode: "400", errMsg: "Invalid JSON" });
      return;
    }
    await handlePaylabsWebhook({ request, response, body, rawBodyText, sendJson });
    return;
  }

  if (pathname.startsWith("/api/payments/paylabs/")) {
    const user = await requireAdmin(request, response);
    if (!user) return;
    const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "")
      ? await readJson(request)
      : {};
    const handled = await handlePaylabsAdminRoute({ request, response, url, body, user, sendJson });
    if (!handled) sendJson(response, 404, { message: "Paylabs route tidak ditemukan." });
    return;
  }

  if (pathname.startsWith("/api/vendor-quote/") || pathname.startsWith("/api/mkt/")) {
    const isPublicMarketplaceRoute =
      pathname.startsWith("/api/vendor-quote/") ||
      pathname.startsWith("/api/mkt/vendor-po/");
    const isMarketplaceAdminRoute = pathname.startsWith("/api/mkt/admin/");
    const user = isPublicMarketplaceRoute
      ? null
      : isMarketplaceAdminRoute
        ? await requireAdmin(request, response)
        : await requireUser(request, response);
    if (!isPublicMarketplaceRoute && !user) return;
    if (isPublicMarketplaceRoute || user) {
      const isMultipart = String(request.headers["content-type"] ?? "").startsWith("multipart/form-data");
      const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "")
        ? isMultipart ? await readMultipartForm(request) : await readJson(request)
        : {};
      const handled = await handleMarketplaceRoute({
        request,
        response,
        url,
        body,
        user,
        isAdmin: isMarketplaceAdminRoute,
        sendJson,
      });
      if (handled) return;
      // Public marketplace links must never fall through to the shared API.
      // A malformed or unknown token is still a local 404, not an upstream
      // response that could expose a different token contract.
      if (isPublicMarketplaceRoute) {
        sendJson(response, 404, {
          message: "Marketplace link tidak ditemukan.",
          code: "TOKEN_INVALID",
        });
        return;
      }
      // Every marketplace namespace is owned by the standalone service.
      // An unknown or not-yet-migrated route must fail locally instead of
      // falling through to the shared API (which may be production).
      if (pathname.startsWith("/api/mkt/")) {
        sendJson(response, 404, {
          message: "Marketplace route tidak ditemukan.",
          service: "customer-portal-api",
        });
        return;
      }
    }
  }
  if (request.method === "GET" && pathname === "/api/portal/auth/capabilities") {
    await handleCapabilities(response);
    return;
  }
  if (pathname.startsWith("/api/ai-agent/")) {
    if (request.method === "POST" && pathname === "/api/ai-agent/chat") {
      await handleChat(request, response, await readJson(request));
      return;
    }
    const sessionMatch = pathname.match(/^\/api\/ai-agent\/session\/([^/]+)$/);
    if (request.method === "GET" && sessionMatch) {
      await handleSession(request, response, sessionMatch[1], url);
      return;
    }
    const adminReplyMatch = pathname.match(/^\/api\/ai-agent\/session\/([^/]+)\/admin-reply$/);
    if (request.method === "POST" && adminReplyMatch) {
      const user = await requireAdmin(request, response);
      if (user) await handleAdminReply(
        request,
        response,
        adminReplyMatch[1],
        await readJson(request),
        user,
      );
      return;
    }
    const byOrderMatch = pathname.match(/^\/api\/ai-agent\/session\/by-order\/(\d+)$/);
    if (request.method === "GET" && byOrderMatch) {
      const user = await requireAdmin(request, response);
      if (user) await handleSessionByOrder(response, byOrderMatch[1], user);
      return;
    }
    if (request.method === "POST" && pathname === "/api/ai-agent/quick-order") {
      const user = getSession(request) ? await requireUser(request, response) : null;
      if (getSession(request) && !user) return;
      await handleQuickOrder(request, response, await readJson(request), user);
      return;
    }
    if (request.method === "POST" && pathname === "/api/ai-agent/quick-product-order") {
      const user = getSession(request) ? await requireUser(request, response) : null;
      if (getSession(request) && !user) return;
      await handleQuickProductOrder(request, response, await readJson(request), user);
      return;
    }
    if (request.method === "POST" && pathname === "/api/ai-agent/upload") {
      const form = await readMultipartForm(request);
      await handleUpload(response, form.file, form.docType);
      return;
    }
    sendJson(response, 404, {
      message: "AI agent route tidak ditemukan.",
      service: "customer-portal-api",
    });
    return;
  }
  if (pathname.startsWith("/api/portal/vendor-invite/")) {
    const isMultipart = String(request.headers["content-type"] ?? "").startsWith("multipart/form-data");
    const body = request.method === "POST"
      ? isMultipart ? await readMultipartForm(request) : await readJson(request)
      : {};
    const handled = await handleVendorInvitationRoute({
      request,
      response,
      url,
      body,
      sendJson,
      sendEmpty,
    });
    if (handled) return;
  }
  if (
    pathname === "/api/import-calculator/rates"
    || pathname === "/api/import-calculator/calculate"
    || pathname === "/api/import-calculator/multi-calculate"
    || pathname === "/api/btki/search"
    || pathname === "/api/portal/calculator-rates-v2"
  ) {
    const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "")
      ? await readJson(request)
      : {};
    const handled = await handleToolRoute({
      request,
      response,
      url,
      body,
      sendJson,
      sendError,
    });
    if (!handled) sendError(response, 404, "Tool route tidak ditemukan.");
    return;
  }
  if (request.method === "GET" && pathname === "/api/login/google") {
    await handleGoogleStart(request, response, url);
    return;
  }
  if (request.method === "GET" && pathname === "/api/callback/google") {
    await handleGoogleCallback(request, response, url);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/google/id-token") {
    await handleGoogleIdToken(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/dev-login") {
    await handleDevLogin(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/login") {
    await handlePasswordLogin(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/forgot-password") {
    await handleForgotPassword(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/reset-password-with-token") {
    await handleResetPasswordWithToken(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/signup") {
    await handleSignup(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/otp/request") {
    await handleEmailOtpRequest(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/otp/verify") {
    await handleEmailOtpVerify(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/wa-otp/send") {
    await handleWaOtpRequest(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/wa-otp/verify") {
    await handleWaOtpVerify(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/wa-login") {
    await handleWaLogin(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/wa-register") {
    await handleWaRegister(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/wa-trusted-login") {
    await handleWaTrustedLogin(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/set-cookie") {
    await handleSetCookie(request, response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/auth/logout") {
    sendEmpty(response, 204, { "Set-Cookie": clearSessionCookies() });
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/auth/me") {
    await handleAuthMe(request, response);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/auth/bootstrap") {
    await handleBootstrap(request, response, url);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/content") {
    await handlePortalContent({
      request,
      response,
      url,
      body: {},
      sendJson,
      sendError,
    });
    return;
  }
  if (pathname === "/api/portal/admin/chatbot") {
    const user = await requireAdmin(request, response);
    if (user) await handleAdminChatbot(request, response);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/admin/fonnte/status") {
    const user = await requireAdmin(request, response);
    if (user) await handleAdminFonnteStatus(response);
    return;
  }
  if (pathname === "/api/portal/admin/operations/health") {
    const user = await requireAdmin(request, response);
    if (!user) return;
    if (request.method === "GET") {
      sendJson(response, 200, await getOperationalSummary());
      return;
    }
    if (request.method === "POST") {
      const body = await readJson(request);
      const action = String(body.action ?? "").trim();
      if (action === "runtime-check") {
        sendJson(response, 200, await runOperationalHealthCheck());
        return;
      }
      if (action === "public-probe") {
        sendJson(response, 200, await runPublicProductionProbe());
        return;
      }
      if (action === "recovery-drill") {
        sendJson(response, 200, await runRecoveryDrill());
        return;
      }
      sendError(response, 400, "Aksi operasi tidak valid.");
      return;
    }
    sendError(response, 405, "Method tidak didukung.");
    return;
  }
  if (pathname.startsWith("/api/portal/admin/vendor-invitations")
      || pathname === "/api/portal/admin/suppliers"
      || pathname.startsWith("/api/portal/admin/suppliers/")) {
    const user = await requireAdmin(request, response);
    if (user) {
      const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "") ? await readJson(request) : {};
      const handled = await handleAdminVendorRoutes({
        request,
        response,
        url,
        body,
        user,
        sendJson,
        sendError,
        sendEmpty,
      });
      if (handled) return;
    }
  }
  if (
    pathname === "/api/portal/admin/services"
    || /^\/api\/portal\/admin\/services\/\d+$/.test(pathname)
    || pathname === "/api/portal/admin/products"
    || /^\/api\/portal\/admin\/products\/\d+$/.test(pathname)
    || pathname === "/api/portal/admin/product-categories"
  ) {
    const user = await requireAdmin(request, response);
    if (user) {
      const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "") ? await readJson(request) : {};
      const handled = await handleAdminCatalog({
        request,
        response,
        url,
        body,
        user,
        sendJson,
        sendError,
        sendEmpty,
      });
      if (handled) return;
    }
  }
  if (
    pathname === "/api/portal/admin/vendor-catalog-items"
    || pathname.startsWith("/api/portal/admin/vendor-catalog-items/")
  ) {
    const user = await requireAdmin(request, response);
    if (user) {
      const isMultipart = String(request.headers["content-type"] ?? "").startsWith("multipart/form-data");
      const body = request.method === "POST" && isMultipart
        ? await readMultipartForm(request)
        : ["POST", "PUT", "PATCH"].includes(request.method ?? "") ? await readJson(request) : {};
      const handled = await handleAdminVendorCatalog({
        request,
        response,
        url,
        body,
        user,
        sendJson,
        sendError,
        sendEmpty,
      });
      if (handled) return;
    }
  }
  if (
    pathname.startsWith("/api/portal/admin/featured-packages")
    || pathname.startsWith("/api/portal/admin/featured-requests")
    || pathname.startsWith("/api/portal/admin/featured-maintenance/")
    || pathname.startsWith("/api/portal/admin/internal-featured/")
  ) {
    const user = await requireAdmin(request, response);
    if (user) {
      const body = ["POST", "PATCH", "PUT"].includes(request.method ?? "") ? await readJson(request) : {};
      const handled = await handleAdminFeatured({
        request,
        response,
        url,
        body,
        user,
        sendJson,
        sendError,
        sendEmpty,
      });
      if (handled) return;
    }
  }
  if (
    pathname === "/api/settings/vehicle-images"
    || pathname === "/api/settings/vehicle-images/upload"
    || pathname === "/api/settings/vehicle-order"
  ) {
    const isPublicVehicleRead = request.method === "GET"
      && (pathname === "/api/settings/vehicle-images" || pathname === "/api/settings/vehicle-order");
    const user = isPublicVehicleRead ? null : await requireAdmin(request, response);
    if (isPublicVehicleRead || user) {
      const isMultipart = String(request.headers["content-type"] ?? "").startsWith("multipart/form-data");
      const body = request.method === "POST" && isMultipart
        ? await readMultipartForm(request)
        : ["POST", "PUT", "PATCH"].includes(request.method ?? "") ? await readJson(request) : {};
      const handled = await handleAdminLegacy({
        request,
        response,
        url,
        body,
        user,
        sendJson,
        sendError,
        sendEmpty,
      });
      if (handled) return;
    }
  }
  if (
    pathname === "/api/portal/admin/content"
    || pathname === "/api/portal/admin/upload"
    || pathname === "/api/portal/admin/delivery-vendors"
    || /^\/api\/portal\/admin\/delivery-vendors\/\d+$/.test(pathname)
    || pathname === "/api/portal/admin/trucking-rates"
    || pathname === "/api/portal/admin/freight-rates"
    || pathname.startsWith("/api/portal/admin/vendor-form/")
    || pathname === "/api/portal/admin/master-price"
    || pathname.startsWith("/api/portal/admin/master-price/")
    || pathname === "/api/portal/admin/wa-logs"
    || pathname === "/api/portal/admin/wa-logs/stats"
    || /^\/api\/portal\/admin\/wa-logs\/\d+\/retry$/.test(pathname)
  ) {
    const user = await requireAdmin(request, response);
    if (user) {
      const isMultipart = String(request.headers["content-type"] ?? "").startsWith("multipart/form-data");
      const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "")
        ? isMultipart ? await readMultipartForm(request) : await readJson(request)
        : {};
      const handled = await handleAdminLegacy({
        request,
        response,
        url,
        body,
        user,
        sendJson,
        sendError,
        sendEmpty,
      });
      if (handled) return;
    }
  }
  if (pathname.startsWith("/api/portal/vendor/")) {
    const user = await requireUser(request, response);
    if (user) {
      const isMultipart = String(request.headers["content-type"] ?? "").startsWith("multipart/form-data");
      const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "")
        ? isMultipart ? await readMultipartForm(request) : await readJson(request)
        : {};
      const handled = await handleVendorPortalRoutes({
        request,
        response,
        url,
        user,
        body,
        sendJson,
        sendError,
        sendEmpty,
      });
      if (handled) return;
    }
  }
  if (
    pathname === "/api/service-packages"
    || pathname.startsWith("/api/service-packages/")
    || pathname === "/api/customer-service-requests"
    || (
      pathname.startsWith("/api/customer-service-requests/")
      && pathname !== "/api/customer-service-requests/public"
    )
  ) {
    const user = await requireUser(request, response);
    if (!user) return;
    const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "")
      ? await readJson(request)
      : {};
    const handled = await handleCustomerServiceRoutes(request, response, url, user, body);
    if (!handled) sendError(response, 404, "Customer service route tidak ditemukan.");
    return;
  }
  if (pathname === "/api/portal/customer-profile") {
    const user = await requireUser(request, response);
    if (!user) return;
    const body = request.method === "PUT" ? await readJson(request) : {};
    await handleServiceProfile(request, response, url, user, body);
    return;
  }
  if (pathname === "/api/portal/customer-profile/by-email") {
    const user = await requireUser(request, response);
    if (!user) return;
    await handleServiceProfile(request, response, url, user);
    return;
  }
  const customerTruckingOrderMatch = pathname.match(/^\/api\/portal\/trucking\/orders\/([^/]+)(?:\/(approve|payments\/manual|payments\/paylabs))?$/);
  if (customerTruckingOrderMatch) {
    const user = await requireUser(request, response);
    if (!user) return;
    const companyIds = await getAccessibleCompanyIds(user);
    const bookingNumber = decodeURIComponent(customerTruckingOrderMatch[1]);
    const action = customerTruckingOrderMatch[2] ?? null;
    if (!action && request.method === "GET") {
      sendJson(response, 200, await customerTruckingOrder({ bookingNumber, user, companyIds }));
      return;
    }
    if (action === "approve" && request.method === "POST") {
      const body = await readJson(request);
      sendJson(response, 200, await customerApproveTrucking({ bookingNumber, user, companyIds, body }));
      return;
    }
    if (action === "payments/manual" && request.method === "POST") {
      const form = await readMultipartForm(request);
      sendJson(response, 201, await customerManualTruckingPayment({ bookingNumber, user, companyIds, form }));
      return;
    }
    if (action === "payments/paylabs" && request.method === "POST") {
      const body = await readJson(request);
      sendJson(response, 200, await customerCreateTruckingPaylabs({ bookingNumber, user, companyIds, request, body }));
      return;
    }
    sendError(response, 405, "Method tidak didukung.");
    return;
  }

  const adminTruckingPaymentMatch = pathname.match(/^\/api\/portal\/admin\/trucking\/([^/]+)\/payments\/(\d+)\/review$/);
  if (adminTruckingPaymentMatch) {
    const admin = await requireAdmin(request, response);
    if (!admin) return;
    if (request.method !== "POST") { sendError(response, 405, "Method tidak didukung."); return; }
    const body = await readJson(request);
    sendJson(response, 200, await adminReviewTruckingPayment({
      bookingNumber: decodeURIComponent(adminTruckingPaymentMatch[1]),
      paymentId: Number(adminTruckingPaymentMatch[2]),
      admin,
      body,
    }));
    return;
  }

  const adminTruckingMatch = pathname.match(/^\/api\/portal\/admin\/trucking(?:\/([^/]+))?(?:\/(review|assign|actual-costs))?$/);
  if (adminTruckingMatch) {
    const admin = await requireAdmin(request, response);
    if (!admin) return;
    const bookingNumber = adminTruckingMatch[1] ? decodeURIComponent(adminTruckingMatch[1]) : null;
    const action = adminTruckingMatch[2] ?? null;
    if (!bookingNumber && request.method === "GET") {
      sendJson(response, 200, await adminListTrucking({
        status: url.searchParams.get("status"),
        limit: url.searchParams.get("limit"),
      }));
      return;
    }
    if (bookingNumber && !action && request.method === "GET") {
      sendJson(response, 200, await adminTruckingDetail({ bookingNumber }));
      return;
    }
    if (bookingNumber && action === "review" && request.method === "POST") {
      const body = await readJson(request);
      sendJson(response, 200, await adminReviewTrucking({ bookingNumber, admin, body }));
      return;
    }
    if (bookingNumber && action === "assign" && request.method === "POST") {
      const body = await readJson(request);
      sendJson(response, 200, await adminAssignTrucking({ bookingNumber, admin, body }));
      return;
    }
    if (bookingNumber && action === "actual-costs" && request.method === "POST") {
      const body = await readJson(request);
      sendJson(response, 200, await adminActualCosts({ bookingNumber, admin, body }));
      return;
    }
    sendError(response, 405, "Method tidak didukung.");
    return;
  }

  const driverTruckingPodMatch = pathname.match(/^\/api\/trucking\/driver\/([^/]+)\/stops\/(\d+)\/pod$/);
  if (driverTruckingPodMatch) {
    if (request.method !== "POST") { sendError(response, 405, "Method tidak didukung."); return; }
    const form = await readMultipartForm(request);
    sendJson(response, 201, await driverUploadTruckingPod({
      token: decodeURIComponent(driverTruckingPodMatch[1]),
      stopId: Number(driverTruckingPodMatch[2]),
      form,
    }));
    return;
  }

  const driverTruckingMatch = pathname.match(/^\/api\/trucking\/driver\/([^/]+)$/);
  if (driverTruckingMatch) {
    const token = decodeURIComponent(driverTruckingMatch[1]);
    if (request.method === "GET") {
      sendJson(response, 200, await driverTruckingDetail({ token }));
      return;
    }
    if (request.method === "POST") {
      const body = await readJson(request);
      sendJson(response, 200, await driverUpdateTrucking({ token, body }));
      return;
    }
    sendError(response, 405, "Method tidak didukung.");
    return;
  }

  if (pathname === "/api/portal/trucking/estimate") {
    const body = request.method === "POST" ? await readJson(request) : {};
    await handleTruckingEstimate(request, response, body);
    return;
  }
  if (pathname === "/api/portal/trucking/bookings") {
    const user = await requireUser(request, response);
    if (!user) return;
    const body = request.method === "POST" ? await readJson(request) : {};
    await handleTruckingBooking(request, response, user, body);
    return;
  }
  if (pathname === "/api/portal/order-upload") {
    const user = await requireUser(request, response);
    if (!user) return;
    if (request.method !== "POST") {
      sendError(response, 405, "Method tidak didukung.");
      return;
    }
    const form = await readMultipartForm(request);
    const companyIds = await getAccessibleCompanyIds(user);
    const uploaded = await uploadOrderDocument({
      customerId: user.id,
      companyId: companyIds[0] ?? null,
      file: form.file,
    });
    sendJson(response, 201, {
      objectPath: uploaded.path,
      fileName: uploaded.fileName,
      mimeType: uploaded.mimeType,
      size: uploaded.size,
    });
    return;
  }

  if (pathname === "/api/settings/company-pickup-address") {
    const user = await requireUser(request, response);
    if (user) await handleCompanyPickupAddress(request, response, user);
    return;
  }
  if (
    pathname === "/api/customer-service-requests/public"
    || pathname === "/api/portal/request-quote"
  ) {
    const body = request.method === "POST" ? await readJson(request) : {};
    if (request.method !== "POST") {
      sendError(response, 405, "Method tidak didukung.");
      return;
    }
    await handlePublicCalculatorQuote(request, response, body);
    return;
  }
  if (
    pathname.startsWith("/api/air-freight/")
    || pathname.startsWith("/api/ocean-freight/")
    || pathname.startsWith("/api/ocean-freight-public/")
    || pathname.startsWith("/api/ocean-freight-form/")
  ) {
    const isPublicFreight =
      pathname === "/api/air-freight/public/estimate"
      || pathname === "/api/ocean-freight/calculate"
      || pathname === "/api/ocean-freight/inquiry"
      || pathname === "/api/ocean-freight-public/estimate"
      || pathname === "/api/ocean-freight-public/inquiry"
      || /^\/api\/air-freight\/approval\/[^/]+(?:\/(?:approve|decline))?$/.test(pathname)
      || /^\/api\/ocean-freight\/quote\/[^/]+(?:\/(?:approve|decline))?$/.test(pathname)
      || /^\/api\/ocean-freight-form\/[^/]+$/.test(pathname);
    const isPublicTracking =
      /^\/api\/air-freight\/public\/track\/[^/]+$/.test(pathname)
      || /^\/api\/ocean-freight\/track\/[^/]+$/.test(pathname);
    const isOptionalAuthFreight =
      pathname === "/api/ocean-freight/inquiry"
      || pathname === "/api/ocean-freight-public/inquiry";
    const user = isOptionalAuthFreight
      ? (getSession(request) ? await requireUser(request, response) : null)
      : isPublicTracking || isPublicFreight
        ? null
        : await requireUser(request, response);
    if (response.writableEnded || (!isPublicTracking && !isPublicFreight && !user)) return;

    const isOceanVendorFormPost =
      request.method === "POST"
      && /^\/api\/ocean-freight-form\/[^/]+$/.test(pathname);
    const form = isOceanVendorFormPost ? await readMultipartForm(request) : undefined;
    const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "") && !isOceanVendorFormPost
      ? await readJson(request)
      : {};
    const handled = await handleFreightRoute({
      request,
      response,
      url,
      user,
      body,
      form,
      sendJson,
      sendError,
    });
    if (!handled) sendError(response, 404, "Freight route tidak ditemukan.");
    return;
  }
  if (
    pathname === "/api/logistic/orders"
    || pathname.startsWith("/api/logistic/orders/")
  ) {
    const isPublicTrack = /^\/api\/logistic\/orders\/track\/[^/]+$/.test(pathname);
    const user = isPublicTrack
      ? (getSession(request) ? await requireUser(request, response) : null)
      : await requireUser(request, response);
    if (response.writableEnded || (!isPublicTrack && !user)) return;
    const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "")
      ? await readJson(request)
      : {};
    const handled = await handleLogisticCustomerRoutes(request, response, url, user, body);
    if (!handled) sendError(response, 404, "Logistic route tidak ditemukan.");
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/onboarding/status") {
    const user = await requireUser(request, response);
    if (user) await handleOnboardingStatus({ request, response, url, user, sendJson, sendError });
    return;
  }
  if (pathname === "/api/portal/onboarding/complete") {
    const user = await requireUser(request, response);
    if (user) {
      const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "") ? await readJson(request) : {};
      await handleOnboardingComplete({ request, response, url, user, body, sendJson, sendError });
    }
    return;
  }
  if (pathname === "/api/portal/onboarding/upload-doc" || pathname === "/api/portal/onboarding/ktp-ocr") {
    const user = await requireUser(request, response);
    if (user) {
      const form = request.method === "POST" ? await readMultipartForm(request) : {};
      const context = { request, response, url, user, form, sendJson, sendError };
      if (pathname === "/api/portal/onboarding/ktp-ocr") {
        await handleKtpOcr(context);
      } else {
        await handleDocumentUpload(context);
      }
    }
    return;
  }
  if (pathname === "/api/customer-verification" || pathname.startsWith("/api/customer-verification/")) {
    const user = await requireUser(request, response);
    if (user) {
      const isDocumentMutation =
        /^\/api\/customer-verification\/documents(?:\/\d+)?$/.test(pathname)
        && ["POST", "PUT"].includes(request.method ?? "");
      const form = isDocumentMutation ? await readMultipartForm(request) : undefined;
      await handleVerification({ request, response, url, user, form, sendJson, sendError, sendEmpty });
    }
    return;
  }
  if (pathname === "/api/portal/admin/customers/stats") {
    const user = await requireAdmin(request, response);
    if (user) await handleAdminCustomerStats({ request, response, url, user, sendJson, sendError });
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/me/documents") {
    const user = await requireUser(request, response);
    if (!user) return;
    const companyIds = await getAccessibleCompanyIds(user);

    const [serviceDocs, logisticProofs, truckingPods, truckingProofs] = await Promise.all([
      query(
        `select d.id,d.document_type,d.file_name,d.file_url,d.verification_status,d.created_at,
                r.request_number
           from public.customer_service_request_documents d
           join public.customer_service_requests r on r.id=d.request_id
          where d.file_url is not null
            and ${tenantScopeSql({alias:"r",legacyOwner:"customer_id",companyParam:2})}
          order by d.created_at desc
          limit 100`,
        [user.id, companyIds],
      ),
      query(
        `select id,order_number,payment_proof_url,payment_status,created_at
           from public.logistic_orders
          where payment_proof_url is not null
            and ${tenantScopeSql({emails:["email"],companyParam:2,emailParam:3})}
          order by created_at desc
          limit 100`,
        [user.id, companyIds, user.email],
      ),
      query(
        `select s.id,b.booking_number,s.sequence_no,s.address,s.pod_path,s.status,s.created_at
           from public.trucking_booking_stops s
           join public.trucking_booking_requests b on b.id=s.booking_id
          where s.pod_path is not null
            and ${tenantScopeSql({alias:"b",legacyOwner:"customer_id",companyParam:2})}
          order by s.created_at desc
          limit 100`,
        [user.id, companyIds],
      ),
      query(
        `select p.id,b.booking_number,p.proof_path,p.status,p.created_at
           from public.trucking_payments p
           join public.trucking_booking_requests b on b.id=p.booking_id
          where p.proof_path is not null
            and ${tenantScopeSql({alias:"b",legacyOwner:"customer_id",companyParam:2})}
          order by p.created_at desc
          limit 100`,
        [user.id, companyIds],
      ),
    ]);

    const sign = async (path) => {
      // A row being visible does not grant access to an arbitrary object key.
      if (!validCustomerDocumentPath(path, { customerId: Number(user.id), companyIds, allowCompanyShared: true })) return null;
      return signedDocumentUrl(path).catch(() => null);
    };

    const documents = (await Promise.all([
      ...serviceDocs.rows.map(async (row) => ({
        id: `service-request-${row.id}`,
        type: "service_request_document",
        title: row.file_name || row.document_type || "Dokumen Layanan",
        reference: row.request_number || null,
        status: row.verification_status || "pending",
        createdAt: row.created_at,
        url: await sign(row.file_url),
      })),
      ...logisticProofs.rows.map(async (row) => ({
        id: `logistic-payment-${row.id}`,
        type: "payment_proof",
        title: "Bukti Pembayaran Logistic",
        reference: row.order_number,
        status: row.payment_status || "submitted",
        createdAt: row.created_at,
        url: await sign(row.payment_proof_url),
      })),
      ...truckingPods.rows.map(async (row) => ({
        id: `trucking-pod-${row.id}`,
        type: "pod",
        title: `POD Tujuan ${row.sequence_no}`,
        reference: row.booking_number,
        status: row.status || "delivered",
        createdAt: row.created_at,
        subtitle: row.address || null,
        url: await sign(row.pod_path),
      })),
      ...truckingProofs.rows.map(async (row) => ({
        id: `trucking-payment-${row.id}`,
        type: "payment_proof",
        title: "Bukti Pembayaran Trucking",
        reference: row.booking_number,
        status: row.status || "submitted",
        createdAt: row.created_at,
        url: await sign(row.proof_path),
      })),
    ])).filter((item) => Boolean(item.url));

    documents.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    sendJson(response, 200, documents);
    return;
  }

  const customerInvoicePaymentMatch = pathname.match(/^\/api\/portal\/me\/invoices\/(\d+)\/payments$/);
  if (customerInvoicePaymentMatch && request.method === "POST") {
    const user = await requireUser(request, response);
    if (user) {
      request.body = await readJson(request);
      await handleCustomerInvoices({
        request,
        response,
        user,
        sendJson,
        sendError,
        invoiceId: Number(customerInvoicePaymentMatch[1]),
      });
    }
    return;
  }
  const customerInvoiceMatch = pathname.match(/^\/api\/portal\/me\/invoices\/(\d+)$/);
  if (request.method === "GET" && customerInvoiceMatch) {
    const user = await requireUser(request, response);
    if (user) await handleCustomerInvoices({
      request,
      response,
      user,
      sendJson,
      sendError,
      invoiceId: Number(customerInvoiceMatch[1]),
    });
    return;
  }
  const paymentProofMatch = pathname.match(/^\/api\/payment-proof\/([^/]+)(?:\/(upload))?$/);
  if (paymentProofMatch) {
    const token = decodeURIComponent(paymentProofMatch[1]);
    const invoiceResult = await query(
      `select id, doc_number, invoice_number, customer_name, grand_total, payment_status,
              proof_url, proof_remarks, proof_uploaded_at, due_date
         from public.sales_documents
        where payment_proof_token = $1
          and invoice_status = 'invoiced'
        limit 1`,
      [token],
    );
    const invoice = invoiceResult.rows[0];
    if (!invoice) {
      sendJson(response, 404, { ok: false, error: "Link pembayaran tidak valid." });
      return;
    }
    if (request.method === "GET" && !paymentProofMatch[2]) {
      sendJson(response, 200, { ok: true, invoice: {
        docNumber: invoice.doc_number,
        invoiceNumber: invoice.invoice_number,
        customerName: invoice.customer_name,
        grandTotal: Number(invoice.grand_total ?? 0),
        paymentStatus: invoice.payment_status,
        proofUrl: invoice.proof_url ? await signedPaymentProofUrl({ token, path: invoice.proof_url }) : null,
        proofRemarks: invoice.proof_remarks,
        proofUploadedAt: invoice.proof_uploaded_at,
        dueDate: invoice.due_date,
      }});
      return;
    }
    if (request.method === "POST" && paymentProofMatch[2] === "upload") {
      if (invoice.proof_url || invoice.proof_uploaded_at) {
        sendJson(response, 200, { ok: true, alreadyUploaded: true });
        return;
      }
      const form = await readMultipartForm(request);
      const file = form.file;
      if (!file) { sendJson(response, 400, { ok: false, error: "File bukti pembayaran wajib diunggah." }); return; }
      const uploaded = await uploadPaymentProof({ token, file });
      const updated = await query(
        `update public.sales_documents
            set proof_url = $1, proof_remarks = $2, proof_uploaded_at = now(),
                payment_status = case when payment_status = 'paid' then payment_status else 'proof_submitted' end,
                updated_at = now()
          where id = $3 and proof_url is null
          returning id`,
        [uploaded.path, String(form.remarks ?? "").trim().slice(0, 500) || null, invoice.id],
      );
      sendJson(response, 200, { ok: true, alreadyUploaded: !updated.rowCount });
      return;
    }
    sendJson(response, 405, { ok: false, error: "Method tidak didukung." });
    return;
  }

  if (request.method === "GET" && pathname === "/api/portal/me/invoices") {
    const user = await requireUser(request, response);
    if (user) await handleCustomerInvoices({ request, response, user, sendJson, sendError });
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/me/payments") {
    const user = await requireUser(request, response);
    if (user) await handleCustomerPayments({ request, response, user, sendJson, sendError });
    return;
  }
  if (request.method === "GET" &&
      pathname === "/api/portal/admin/accounting/attestation-config") {
    const user = await requireAdmin(request, response);
    if (!user) return;
    const required = isDualSuperAdminProofRequired() &&
      process.env.CUSTOMER_PORTAL_REQUIRE_BIZPORTAL_ATTEST_DEV === "true";
    if (!required) {
      sendJson(response, 200, {required:false,ownerHandoff:false});
      return;
    }
    const configured = (process.env.CUSTOMER_PORTAL_BIZPORTAL_AUTH_ORIGIN_DEV ?? "").trim();
    let bizportalOrigin = null;
    try {
      const origin = new URL(configured);
      if (origin.origin === configured && !origin.username && !origin.password &&
          (origin.protocol === "https:" ||
           (origin.protocol === "http:" && origin.hostname === "127.0.0.1"))) {
        bizportalOrigin = origin.origin;
      }
    } catch {}
    if (!bizportalOrigin) {
      sendError(response, 503, "Alamat BizPortal DEV untuk otorisasi belum terverifikasi.");
      return;
    }
    sendJson(response, 200, {required:true,bizportalOrigin,ownerHandoff:isInvoiceOwnerHandoffEnabled()});
    return;
  }
  // Source-only, opt-in DEV Owner handoff. A separate authenticated BizPortal
  // browser submits the independent signed proof, but only the ORIGINAL Portal
  // issuer may claim it and invoke the unchanged Invoice handler.
  const handoffReviewMatch = pathname.match(/^\/api\/portal\/dev\/invoice-owner-handoff\/([A-Za-z0-9_-]{43})\/review$/);
  if (handoffReviewMatch && request.method === "GET") {
    if(!isInvoiceOwnerHandoffEnabled()) {
      sendError(response,404,"Endpoint tidak tersedia.");return;
    }
    // Only the random 80s capability ticket can read this transient source.
    // No PII is embedded in the URL, HMAC challenge or GitHub artifacts.
    const review=readInvoiceOwnerHandoffReview({ticket:handoffReviewMatch[1]});
    if (isAutomaticInvoiceDevEnabled() &&
        isAutomaticInvoicePilotInvoice(review?.snapshot?.invoiceId, review?.snapshot?.companyId)) {
      sendError(response,404,"Persetujuan Owner per invoice dinonaktifkan khusus untuk Order QA #108.");
      return;
    }
    sendJson(response,200,review,{
      "Referrer-Policy":"no-referrer",
      "X-Frame-Options":"DENY",
      "Content-Security-Policy":"default-src 'none'",
    });
    return;
  }
  const handoffReceiveMatch = pathname.match(/^\/api\/portal\/dev\/invoice-owner-handoff\/([A-Za-z0-9_-]{43})$/);
  if (handoffReceiveMatch && request.method === "POST") {
    if (!isTrustedInvoiceOwnerHandoffPost(request)) {
      sendError(response, 403, "Handoff OTP tidak diizinkan.");
      return;
    }
    const bytes = await readRawBody(request, 2300);
    const fields = new URLSearchParams(bytes?.toString("utf8") ?? "");
    if ([...fields.keys()].length !== 1 || !fields.has("proof")) {
      sendError(response, 400, "Bukti persetujuan tidak valid.");
      return;
    }
    const handoffReview = readInvoiceOwnerHandoffReview({ticket:handoffReceiveMatch[1]});
    if (isAutomaticInvoiceDevEnabled() &&
        isAutomaticInvoicePilotInvoice(handoffReview?.snapshot?.invoiceId, handoffReview?.snapshot?.companyId)) {
      sendError(response,404,"Persetujuan Owner per invoice dinonaktifkan khusus untuk Order QA #108.");
      return;
    }
    submitInvoiceOwnerHandoff({
      ticket:handoffReceiveMatch[1],proof:fields.get("proof"),
      verify:verifyIndependentBizPortalSuperAdminProof,
    });
    response.writeHead(200,{
      "Content-Type":"text/html; charset=utf-8",
      "Cache-Control":"no-store","Referrer-Policy":"no-referrer",
      "Content-Security-Policy":"default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      "X-Frame-Options":"DENY",
    });
    response.end("<!doctype html><html lang=\"id\"><meta charset=\"utf-8\"><title>Persetujuan terkirim</title><body>Persetujuan Owner berhasil dikirim. Admin penerbit masih harus menerbitkan Invoice melalui akun Portal miliknya.</body></html>");
    return;
  }
  const adminInvoiceHandoffStart = pathname.match(/^\/api\/portal\/admin\/invoices\/(\d+)\/owner-handoff$/);
  if (adminInvoiceHandoffStart && request.method === "POST") {
    const user = await requireAdmin(request,response);
    if (!user) return;
    if (!isInvoiceOwnerHandoffEnabled()) {sendError(response,404,"Endpoint tidak tersedia.");return;}
    const invoiceId=Number(adminInvoiceHandoffStart[1]);
    if (!Number.isSafeInteger(invoiceId) || invoiceId<=0) {
      sendError(response,400,"Invoice tidak valid.");return;
    }
    const result=await query(
      `select id,company_id from public.sales_documents
        where id=$1 and company_id in (1,3)
          and invoice_status in ('to_invoice','invoiced') limit 2`,
      [invoiceId],
    );
    if(result.rows.length!==1){sendError(response,404,"Invoice tidak ditemukan.");return;}
    const companyId=Number(result.rows[0].company_id);
    if (isAutomaticInvoiceDevEnabled() && isAutomaticInvoicePilotInvoice(invoiceId, companyId)) {
      sendError(response,404,"Persetujuan Owner per invoice dinonaktifkan khusus untuk Order QA #108.");
      return;
    }
    // Read-only preflight prevents an ordinary/unassigned Portal Admin from
    // prompting an Owner to authorize an Invoice they cannot lawfully issue.
    // Final issuance STILL rechecks both identities under company RLS + locks.
    const scopedIssuer=await query(
      `select id from public.users
        where lower(trim(email))=lower(trim($1))
          and is_active is true and status='active'
          and (
            (role='admin' and company_id=$2)
            or (role='super_admin' and system_role='super_admin'
                and (company_id is null or company_id=$2))
          )
        limit 2`,
      [user.email,companyId],
    );
    if (scopedIssuer.rows.length!==1) {
      sendError(response,403,"Admin penerbit belum memiliki penugasan perusahaan yang sah.");
      return;
    }
    const reviewSnapshot=await readInvoiceOwnerReviewSnapshot(query,invoiceId);
    if(reviewSnapshot.companyId!==companyId) {
      sendError(response,409,"Perusahaan Invoice berubah.");return;
    }
    const challenge=mintPortalInvoiceChallenge({
      portalUser:user,invoiceId,companyId,
      reviewDigest:invoiceOwnerReviewDigest(reviewSnapshot),
    });
    const handoff=createInvoiceOwnerHandoff({
      issuer:user,invoiceId,companyId,challenge,reviewSnapshot,
      bizportalOrigin:process.env.CUSTOMER_PORTAL_BIZPORTAL_AUTH_ORIGIN_DEV,
    });
    sendJson(response,200,handoff);
    return;
  }
  const adminInvoiceHandoffTake = pathname.match(/^\/api\/portal\/admin\/invoices\/(\d+)\/owner-handoff\/([A-Za-z0-9_-]{43})$/);
  if (adminInvoiceHandoffTake && request.method === "GET") {
    const user = await requireAdmin(request,response);
    if(!user)return;
    if(!isInvoiceOwnerHandoffEnabled()){sendError(response,404,"Endpoint tidak tersedia.");return;}
    const invoiceId=Number(adminInvoiceHandoffTake[1]);
    if (isAutomaticInvoiceDevEnabled() && isAutomaticInvoicePilotInvoice(invoiceId, 1)) {
      sendError(response,404,"Persetujuan Owner per invoice dinonaktifkan khusus untuk Order QA #108.");
      return;
    }
    const result=takeInvoiceOwnerHandoff({
      ticket:adminInvoiceHandoffTake[2],issuer:user,
      invoiceId,
    });
    sendJson(response,200,result);
    return;
  }
  const adminInvoiceChallengeMatch = pathname.match(/^\/api\/portal\/admin\/invoices\/(\d+)\/accounting-challenge$/);
  if (adminInvoiceChallengeMatch && request.method === "GET") {
    const user = await requireAdmin(request, response);
    if (!user) return;
    if (!isDualSuperAdminProofRequired() ||
        process.env.CUSTOMER_PORTAL_REQUIRE_BIZPORTAL_ATTEST_DEV !== "true") {
      sendError(response, 404, "Endpoint tidak tersedia.");
      return;
    }
    const invoiceId = Number(adminInvoiceChallengeMatch[1]);
    if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0) {
      sendError(response, 400, "Invoice tidak valid.");
      return;
    }
    const result = await query(
      `select id, company_id from public.sales_documents
        where id=$1 and company_id in (1,3)
          and invoice_status in ('to_invoice','invoiced')
        limit 1`,
      [invoiceId],
    );
    if (result.rows.length !== 1) {
      sendError(response, 404, "Invoice tidak ditemukan.");
      return;
    }
    if (isAutomaticInvoiceDevEnabled() &&
        isAutomaticInvoicePilotInvoice(invoiceId, Number(result.rows[0].company_id))) {
      sendError(response,404,"Persetujuan Owner per invoice dinonaktifkan khusus untuk Order QA #108.");
      return;
    }
    const snapshot=invoiceReviewSnapshotRequired()
      ? await readInvoiceOwnerReviewSnapshot(query,invoiceId) : null;
    if(snapshot && snapshot.companyId!==Number(result.rows[0].company_id)) {
      sendError(response,409,"Perusahaan Invoice berubah.");return;
    }
    const challenge = mintPortalInvoiceChallenge({
      portalUser:user,invoiceId,companyId:Number(result.rows[0].company_id),
      ...(snapshot?{reviewDigest:invoiceOwnerReviewDigest(snapshot)}:{}),
    });
    sendJson(response, 200, {challenge,expiresInSeconds:90});
    return;
  }
  // Read-only assessment. This route never records approval, changes roles,
  // installs relock, enables AR, or triggers an invoice.
  if (request.method === "GET" && pathname === "/api/portal/admin/dba/approval-readiness") {
    if (APP_ENV !== "development" || process.env.NODE_ENV !== "development") {
      sendError(response, 404, "Route tidak tersedia.");
      return;
    }
    const user = await requireAdmin(request, response);
    if (!user) return;
    const operation = url.searchParams.get("operation") ?? "";
    try {
      const assessment = await readCstDevDbaApprovalReadiness({
        operation, portalUser: user, dbQuery: query,
      });
      sendJson(response, 200, assessment);
    } catch {
      sendError(response, 503, "Pemeriksaan identitas kanonis DBA belum tersedia.");
    }
    return;
  }
  // GET is a read-only status poll. Never use the POST issuer in dashboard polling.
  if (request.method === "GET" && pathname === "/api/portal/admin/invoices/auto-issue-status") {
    const user = await requireAdmin(request, response);
    if (!user) return;
    try {
      const snapshot = await readDevAutoInvoiceStatus({user,dbQuery:query});
      const {httpStatus, ...data} = snapshot;
      sendJson(response,httpStatus,data);
    } catch {
      sendError(response,503,"Kesiapan Invoice DEV belum dapat diperiksa.");
    }
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/admin/invoices/auto-issue-ready") {
    const user = await requireAdmin(request, response);
    if (!user) return;
    if (!isAutomaticInvoiceDevEnabled() || !isDevInvoiceScopedWriterRequested(process.env)) {
      sendError(response, 404, "Otomatisasi invoice DEV belum tersedia.");
      return;
    }
    let postSalesInvoiceWithClient = null;
    try {
      postSalesInvoiceWithClient = await loadDevOriginalAccountingOwner();
      if (typeof postSalesInvoiceWithClient !== "function") {
        sendError(response, 503, "Paket Accounting DEV belum siap atau tidak terverifikasi.");
        return;
      }
    } catch {
      sendError(response, 503, "Paket Accounting DEV belum siap atau tidak terverifikasi.");
      return;
    }
    await handleAutomaticInvoiceRun({
      request, response, user, sendJson, sendError, postSalesInvoiceWithClient,
    });
    return;
  }
  const adminInvoiceActionMatch = pathname.match(/^\/api\/portal\/admin\/invoices\/(\d+)\/action$/);
  if (adminInvoiceActionMatch && request.method === "POST") {
    const user = await requireAdmin(request, response);
    if (user) {
      request.body = await readJson(request);
      // The HTTP request cannot select the Accounting writer: only the
      // server-side SHA-256-pinned owner is accepted after requireAdmin().
      let postSalesInvoiceWithClient = null;
      if (request.body?.action === "mark_invoiced") {
        // DEV-only HTTP release gate: do not let incomplete feature-flag
        // combinations reach the legacy Invoice status/notification handler.
        // Reuse the reviewed three-flag company-writer readiness contract;
        // the actual scoped writer/RLS/Owner/GL/AR still checks independently.
        if (APP_ENV === "development"
            && !isDevInvoiceScopedWriterRequested(process.env)) {
          sendError(response, 503, "Invoice DEV menunggu posting atomik, bukti AR dan persetujuan Super Admin.");
          return;
        }
        try {
          postSalesInvoiceWithClient = await loadDevOriginalAccountingOwner();
          if (process.env.CUSTOMER_PORTAL_ATOMIC_ACCOUNTING_POST_DEV === "true"
              && typeof postSalesInvoiceWithClient !== "function") {
            sendError(response, 503, "Paket Accounting DEV belum siap atau tidak terverifikasi.");
            return;
          }
        } catch {
          // Fail before entering the Invoice transaction if the trusted
          // runtime package is missing, unpinned or otherwise invalid.
          sendError(response, 503, "Paket Accounting DEV belum siap atau tidak terverifikasi.");
          return;
        }
      }
      await handleAdminInvoices({
        request,
        response,
        user,
        sendJson,
        sendError,
        invoiceId: Number(adminInvoiceActionMatch[1]),
        postSalesInvoiceWithClient,
        verifySignedBizPortalProof: verifyIndependentBizPortalSuperAdminProof,
      });
    }
    return;
  }
  const adminInvoiceMatch = pathname.match(/^\/api\/portal\/admin\/invoices\/(\d+)$/);
  if (request.method === "GET" && adminInvoiceMatch) {
    const user = await requireAdmin(request, response);
    if (user) await handleAdminInvoices({
      request,
      response,
      user,
      sendJson,
      sendError,
      invoiceId: Number(adminInvoiceMatch[1]),
    });
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/admin/invoices") {
    const user = await requireAdmin(request, response);
    if (user) await handleAdminInvoices({ request, response, user, sendJson, sendError });
    return;
  }
  const adminPaymentStatusMatch = pathname.match(/^\/api\/portal\/admin\/payments\/(\d+)\/status$/);
  if (adminPaymentStatusMatch && request.method === "POST") {
    const user = await requireAdmin(request, response);
    if (user) {
      request.body = await readJson(request);
      await handleAdminPayments({
        request,
        response,
        user,
        sendJson,
        sendError,
        paymentId: Number(adminPaymentStatusMatch[1]),
      });
    }
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/admin/payments") {
    const user = await requireAdmin(request, response);
    if (user) await handleAdminPayments({ request, response, user, sendJson, sendError });
    return;
  }
  if (pathname === "/api/portal/admin/customers" || /^\/api\/portal\/admin\/customers\/\d+$/.test(pathname)) {
    const user = await requireAdmin(request, response);
    if (user) {
      const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "") ? await readJson(request) : {};
      await handleAdminCustomers({ request, response, url, user, body, sendJson, sendError });
    }
    return;
  }
  if (pathname === "/api/portal/admin/approvals" || pathname === "/api/portal/admin/approvals/stats" || /^\/api\/portal\/admin\/approvals\/\d+(?:\/audit)?$/.test(pathname)) {
    const user = await requireAdmin(request, response);
    if (user) {
      const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "") ? await readJson(request) : {};
      await handleAdminApprovals({ request, response, url, user, body, sendJson, sendError });
    }
    return;
  }
  if (pathname === "/api/portal/admin/company-requests" || /^\/api\/portal\/admin\/company-requests\/\d+(?:\/self-approval-challenge)?$/.test(pathname)) {
    const user = await requireAdmin(request, response);
    if (user) {
      const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "") ? await readJson(request) : {};
      await handleAdminCompanyRequests({ request, response, url, user, body, sendJson, sendError });
    }
    return;
  }
  if (pathname === "/api/portal/admin/service-operations" || /^\/api\/portal\/admin\/service-operations\/[^/]+\/\d+(?:\/actions|\/vendor-routing(?:\/(?:invite-link|whatsapp-readiness|send-whatsapp|whatsapp-sync|whatsapp-status))?)?$/.test(pathname)) {
    const user = await requireAdmin(request, response);
    if (user) {
      const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "") ? await readJson(request) : {};
      await handleServiceOperations({ request, response, url, user, body, sendJson, sendError });
    }
    return;
  }
  if (pathname === "/api/portal/admin/service-operations/notifications"
      || pathname === "/api/portal/admin/service-operations/notifications/mark-all-read"
      || /^\/api\/portal\/admin\/service-operations\/notifications\/\d+\/read$/.test(pathname)) {
    const user = await requireAdmin(request, response);
    if (user) {
      const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "") ? await readJson(request) : {};
      await handleAdminNotifications({ request, response, url, user, body, sendJson, sendError, sendEmpty });
    }
    return;
  }
  if (pathname === "/api/portal/organization") {
    const user = await requireUser(request, response);
    if (!user) return;
    if (request.method === "GET") {
      await handleOrganization(request, response);
    } else {
      const body = ["POST", "PUT", "PATCH"].includes(request.method ?? "") ? await readJson(request) : {};
      await handleOrganizationMutation({ request, response, url, user, body, sendJson, sendError });
    }
    return;
  }
  if (pathname === "/api/portal/me/avatar") {
    await handlePortalAvatarUpload(request, response);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/me") {
    await handleAuthMe(request, response);
    return;
  }
  if (request.method === "PUT" && pathname === "/api/portal/me") {
    await handlePortalProfileUpdate(request, response);
    return;
  }
  if (
    pathname === "/api/portal/orders"
    || /^\/api\/portal\/orders\/\d+\/cancel$/.test(pathname)
  ) {
    await handlePortalCompatOrders(request, response, "orders");
    return;
  }
  if (
    pathname === "/api/portal/logistic-orders"
    || /^\/api\/portal\/logistic-orders\/\d+\/cancel$/.test(pathname)
  ) {
    await handlePortalCompatOrders(request, response, "logistic-orders");
    return;
  }
  if (pathname === "/api/portal/product-orders") {
    if (request.method === "POST") await handleCreateProductOrder(request, response);
    else await handlePortalCompatOrders(request, response, "product-orders");
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/service-orders") {
    await handlePortalCompatOrders(request, response, "service-orders");
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/me/dashboard-stats") {
    await handlePortalDashboardStats(request, response);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/organization/companies") {
    await handleOrganizationCompanies(request, response, url);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/order-feed") {
    await handlePortalOrderFeed(request, response);
    return;
  }
  const marketplaceRfqsMatch = pathname.match(/^\/api\/mkt\/portal\/rfqs\/(\d+)$/);
  if (request.method === "GET" && marketplaceRfqsMatch) {
    await handleMarketplaceRfqDetail(request, response, Number(marketplaceRfqsMatch[1]));
    return;
  }
  if (request.method === "GET" && pathname === "/api/mkt/portal/rfqs") {
    await handleMarketplaceRfqs(request, response, url);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/notifications") {
    await handleNotifications(request, response);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/notifications/events") {
    await handleNotificationEvents(request, response);
    return;
  }
  if (request.method === "GET" && pathname === "/api/ecommerce/events") {
    handlePublicEvents(request, response);
    return;
  }
  if (request.method === "GET" && pathname === "/api/ecommerce/usd-idr-rate") {
    handleUsdIdrRate(response);
    return;
  }
  if (request.method === "POST" && pathname === "/api/portal/notifications/read-all") {
    const user = await requireUser(request, response);
    if (user) await handleMarkAllNotificationsRead(response, user);
    return;
  }
  const notificationMatch = pathname.match(/^\/api\/portal\/notifications\/(\d+)\/read$/);
  if (request.method === "POST" && notificationMatch) {
    const user = await requireUser(request, response);
    if (user) await handleMarkNotificationRead(request, response, user, Number(notificationMatch[1]));
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/services") {
    await handleServices(response);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/products") {
    await handlePublicProducts(response);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/company") {
    await handlePortalCompany(response);
    return;
  }
  const vendorPublicProfileMatch = pathname.match(/^\/api\/portal\/vendors\/(\d+)\/public-profile$/);
  if (request.method === "GET" && vendorPublicProfileMatch) {
    await handleVendorPublicProfile(response, vendorPublicProfileMatch[1]);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/marketplace") {
    await handleMarketplace(response, url);
    return;
  }
  const marketplaceRecommendationMatch = pathname.match(/^\/api\/portal\/marketplace\/(\d+)\/(related|similar|same-province)$/);
  if (request.method === "GET" && marketplaceRecommendationMatch) {
    await handleMarketplaceRecommendations(
      response,
      marketplaceRecommendationMatch[1],
      marketplaceRecommendationMatch[2],
    );
    return;
  }
  // The existing product-detail RFQ form uses this DEV-only canonical bridge.
  // Customer identity and company approval come from the signed session / DB.
  const marketplaceQuoteMatch = pathname.match(/^\/api\/portal\/marketplace\/(\d+)\/quote$/);
  if (request.method === "POST" && marketplaceQuoteMatch) {
    const user = await requireUser(request, response);
    if (!user) return;
    await handleDevCustomerMarketplaceQuote({
      request, response, itemId: marketplaceQuoteMatch[1],
      body: await readJson(request), user, sendJson,
    });
    return;
  }
  const marketplaceItemMatch = pathname.match(/^\/api\/portal\/marketplace\/(\d+)$/);
  if (request.method === "GET" && marketplaceItemMatch) {
    await handleMarketplaceItem(response, marketplaceItemMatch[1]);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/marketplace/featured") {
    await handleMarketplaceFeatured(response, url);
    return;
  }
  if (request.method === "GET" && pathname === "/api/portal/marketplace/stats") {
    await handleMarketplaceStats(response);
    return;
  }
  if (request.method === "GET" && pathname === "/api/marketplace/categories") {
    await handleMarketplaceCategories(response);
    return;
  }

  if (!pathname.startsWith("/api/") && (IS_PRODUCTION || (APP_ENV === "development" && process.env.CUSTOMER_PORTAL_DEV_VPS_SERVE_STATIC === "1"))) {
    if (await serveStatic(request, response, pathname)) return;
  }

  if (response.writableEnded) return;
  sendJson(response, 404, {
    message: "Customer Portal API route not found.",
    service: "customer-portal-api",
    code: "CUSTOMER_PORTAL_LOCAL_ENDPOINT_NOT_FOUND",
  });
}

const server = http.createServer(async (request, response) => {
  try {
    await route(request, response);
  } catch (error) {
    const status = Number(error?.statusCode) || 500;
    if (status >= 500) console.error("[customer-portal-api] request failed", error?.stack ?? error?.message ?? error);
    if (!response.headersSent) sendError(response, status, status === 500 ? "Internal server error." : error.message);
    else response.end();
  }
});

let whatsappTimer = null;
let whatsappRunInFlight = false;

async function startupPreflight() {
  for (let attempt = 1; attempt <= STARTUP_MAX_ATTEMPTS; attempt += 1) {
    try {
      await checkDatabase();
      try {
        await checkStorageReadiness();
      } catch (storageError) {
        console.warn(
          "[customer-portal-api] document storage degraded; core APIs remain available",
          storageError?.code ?? storageError?.message ?? storageError,
        );
      }
      console.log(`[customer-portal-api] startup preflight passed on attempt ${attempt}/${STARTUP_MAX_ATTEMPTS}`);
      return;
    } catch (error) {
      console.error(
        `[customer-portal-api] startup preflight failed attempt ${attempt}/${STARTUP_MAX_ATTEMPTS}`,
        error?.code ?? error?.message ?? error,
      );
      if (attempt >= STARTUP_MAX_ATTEMPTS) throw error;
      await sleep(STARTUP_RETRY_MS);
    }
  }
}

function startWorkers() {
  if (!IS_PRODUCTION || process.env.CUSTOMER_PORTAL_WA_WORKER_ENABLED === "false") return;
  if (whatsappTimer) return;
  const workerStartedAt = new Date().toISOString();
  const run = async () => {
    if (whatsappRunInFlight) return;
    whatsappRunInFlight = true;
    try {
      const result = await processMarketplaceWhatsAppQueue({ createdAfter: workerStartedAt });
      if (result?.skipped) {
        console.info("[customer-portal-api] WhatsApp worker idle", { reason: result.skipped });
      } else if (Number(result?.processed ?? 0) > 0 || Number(result?.failed ?? 0) > 0) {
        console.info("[customer-portal-api] WhatsApp worker cycle", {
          processed: Number(result?.processed ?? 0),
          sent: Number(result?.sent ?? 0),
          failed: Number(result?.failed ?? 0),
        });
      }
    } catch (error) {
      console.error("[customer-portal-api] WhatsApp worker failed", error?.message ?? error);
    } finally {
      whatsappRunInFlight = false;
    }
  };
  whatsappTimer = setInterval(() => void run(), 60_000);
  whatsappTimer.unref?.();
  setTimeout(() => void run(), 5_000).unref?.();
}

function stopWorkers() {
  if (whatsappTimer) clearInterval(whatsappTimer);
  whatsappTimer = null;
  whatsappRunInFlight = false;
}

function startBackgroundJobs() {
  startWorkers();
  if (IS_PRODUCTION) startOperationalMonitoring();
}

function stopBackgroundJobs() {
  stopWorkers();
  stopOperationalMonitoring();
}

async function establishRuntimeReadiness() {
  while (runtimeState !== "draining") {
    try {
      runtimeState = "starting";
      await startupPreflight();
      if (runtimeState === "draining") return;
      runtimeState = "ready";
      runtimeReadyAt = new Date().toISOString();
      console.log(`[customer-portal-api] runtime ready release=${process.env.PORTAL_RELEASE_ID ?? "local-development"}`);
      if (IS_PRODUCTION) {
        startBackgroundLeadership({
          onAcquired: async () => startBackgroundJobs(),
          onLost: async () => stopBackgroundJobs(),
        });
      } else {
        // Read provider receipts for queued DEV invites. No outbound worker.
        startDevVendorWaStatusPoller();
      }
      return;
    } catch (error) {
      runtimeState = "degraded";
      console.error("[customer-portal-api] dependencies not ready; frontend remains available and API stays gated", error?.stack ?? error);
      await sleep(10_000);
    }
  }
}

async function startServer() {
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(PORT, process.env.PORTAL_DEV_BIND_HOST === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0");
  });

  server.keepAliveTimeout = Math.max(5_000, Number(process.env.PORTAL_KEEPALIVE_TIMEOUT_MS ?? 65_000));
  server.headersTimeout = Math.max(server.keepAliveTimeout + 1_000, Number(process.env.PORTAL_HEADERS_TIMEOUT_MS ?? 66_000));
  console.log(`[customer-portal-api] listening on :${PORT} (${APP_ENV}) while dependencies warm up; release=${process.env.PORTAL_RELEASE_ID ?? "local-development"}`);
  void establishRuntimeReadiness();
}

async function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    runtimeState = "draining";
    console.log(`[customer-portal-api] ${signal}, draining for ${DRAIN_DELAY_MS}ms before shutdown`);
    await stopDevVendorWaStatusPoller();
    stopBackgroundJobs();
    await stopBackgroundLeadership();

    // Give the upstream proxy time to observe /api/readyz=503 and stop routing
    // new requests to this instance before we stop accepting connections.
    if (DRAIN_DELAY_MS > 0) await sleep(DRAIN_DELAY_MS);

    const closeServer = new Promise((resolve) => {
      server.close(() => resolve("closed"));
      server.closeIdleConnections?.();
    });
    const forced = sleep(SHUTDOWN_TIMEOUT_MS).then(() => "timeout");
    const result = await Promise.race([closeServer, forced]);
    if (result === "timeout") {
      console.error(`[customer-portal-api] graceful shutdown exceeded ${SHUTDOWN_TIMEOUT_MS}ms; forcing remaining connections closed`);
      server.closeAllConnections?.();
    }

    try {
      await closeDatabase();
    } catch (error) {
      console.error("[customer-portal-api] database close failed", error?.message ?? error);
    }
    console.log("[customer-portal-api] shutdown complete");
  })();

  try {
    await shutdownPromise;
    process.exitCode = 0;
  } catch (error) {
    console.error("[customer-portal-api] shutdown failed", error?.stack ?? error);
    process.exitCode = 1;
  }
  return shutdownPromise;
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

startServer().catch(async (error) => {
  runtimeState = "failed";
  console.error("[customer-portal-api] failed to open HTTP listener", error?.stack ?? error);
  try { await closeDatabase(); } catch {}
  process.exit(1);
});