// Read-only public monitoring. Never log response bodies or exception messages.
const SHA = /^[a-f0-9]{40}$/;
const MAX_BYTES = 256 * 1024;
export const validRelease = (value) => typeof value === "string" && SHA.test(value);

export async function boundedProbe(origin, path, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  const started = Date.now();
  let response;
  try {
    response = await fetchImpl(new URL(path, origin), {
      method: "GET", redirect: "manual", cache: "no-store", signal,
      headers: { "Cache-Control": "no-cache, no-store", Accept: path === "/" ? "text/html" : "application/json" },
    });
    const statusCode = response.status;
    const metadata = { path, statusCode, durationMs: Date.now() - started };
    if (statusCode !== 200) {
      await response.body?.cancel();
      return { ...metadata, reason: "http-status" };
    }
    const reader = response.body?.getReader();
    const chunks = [];
    let size = 0;
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_BYTES) {
            // A homepage only needs its initial HTML; do not read arbitrary page bodies.
            if (path === "/" && chunks.length && /<!doctype\s+html/i.test(Buffer.concat(chunks).toString("utf8"))) {
              await reader.cancel();
              return { ...metadata, html: true };
            }
            await reader.cancel();
            return { ...metadata, reason: "response-too-large" };
          }
          chunks.push(Buffer.from(value));
          if (path === "/" && /<!doctype\s+html/i.test(Buffer.concat(chunks).toString("utf8"))) {
            await reader.cancel();
            return { ...metadata, html: true };
          }
        }
      } finally { reader.releaseLock(); }
    }
    if (path === "/") return { ...metadata, reason: "invalid-homepage" };
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!body || typeof body !== "object" || Array.isArray(body)) throw Error();
      return { ...metadata, body };
    } catch { return { ...metadata, reason: "invalid-json" }; }
  } catch {
    return { path, statusCode: response?.status ?? null, durationMs: Date.now() - started,
      reason: signal.aborted ? "timeout" : "transport-error" };
  }
}

export async function inspectPublicProduction({ origin, expectedRelease, mode = "availability", probe = boundedProbe }) {
  if (!["availability", "release-only", "release"].includes(mode)) throw Error("Invalid monitor mode");
  if (mode !== "availability" && !validRelease(expectedRelease)) return { ok: false, reason: "invalid-expected-release", probes: [] };
  const paths = mode === "release-only" ? ["/api/portal/release-info"] :
    ["/api/healthz", "/api/readyz", "/api/portal/auth/capabilities", "/"];
  if (mode === "release") paths.push("/api/portal/release-info");
  const probes = [];
  const markers = [];
  let storage = "unknown";
  for (const path of paths) {
    const result = await probe(origin, path);
    const b = result.body;
    let reason = result.reason;
    if (!reason && result.statusCode !== 200) reason = "http-status";
    if (!reason) {
      if (path === "/api/healthz" && (b?.status !== "ok" || b?.runtimeState !== "ready" || b?.appEnv !== "production" || b?.databaseEnvironment !== "production")) reason = "health-not-ready";
      if (path === "/api/readyz") {
        if (b?.status !== "ready" || b?.database !== "connected" || b?.runtimeState !== "ready" || b?.appEnv !== "production" || b?.databaseEnvironment !== "production") reason = "readiness-not-ready";
        else storage = b.storage === "private" && b.storageDegraded !== true ? "private" : "degraded";
      }
      if (path === "/api/portal/auth/capabilities" && (["google","emailOtp","password"].some(k => b?.[k] !== true) || b?.devLogin !== false)) reason = "auth-capability-mismatch";
      if (path === "/" && result.html !== true) reason = "invalid-homepage";
      if (path === "/api/healthz" || path === "/api/readyz" || path === "/api/portal/release-info") {
        if (!validRelease(b?.releaseId)) reason ||= "missing-or-invalid-release";
        else {
          markers.push(b.releaseId);
          if (mode !== "availability" && b.releaseId !== expectedRelease) reason ||= "release-drift";
        }
      }
    }
    probes.push({ path, statusCode: result.statusCode, durationMs: result.durationMs, ok: !reason, ...(reason ? { reason } : {}) });
  }
  const mixed = new Set(markers).size > 1;
  const failed = probes.some(p => !p.ok) || mixed;
  // Keep core readiness and optional storage degradation distinct. Promotion
  // requires private storage in addition to core availability.
  const ok = !failed && (mode === "release-only" || storage === "private" || mode === "availability");
  return { ok, reason: mixed ? "mixed-release" : failed ? "probe-failed" : storage === "degraded" ? "storage-degraded" : "healthy",
    storage, probes, ...(mode !== "availability" ? { expectedRelease } : {}), releaseIds: [...new Set(markers)] };
}
