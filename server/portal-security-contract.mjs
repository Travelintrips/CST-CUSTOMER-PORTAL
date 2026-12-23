// Pure boundary helpers: no network, database access, or side effects.
export function isIsolatedTestAuthEnabled(env = process.env) {
  if (env.APP_ENV === "production" || env.NODE_ENV === "production" ||
      env.REPLIT_DEPLOYMENT === "1" || env.CUSTOMER_PORTAL_DEV_SINGLE_LOGIN === "true") return false;
  return env.NODE_ENV === "test" || (
    env.APP_ENV === "development" && env.CUSTOMER_PORTAL_TEST_AUTH_ENABLED === "true"
  );
}

export function databaseConnectionConfig(dsn, env = process.env) {
  const url = new URL(dsn);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("Invalid PostgreSQL connection scheme");
  // pg parses SSL options from a connection string and can override the explicit
  // TLS object. Normalize them out; verify servers with the system or provided CA.
  const tlsOptions = new Set(["ssl", "sslmode", "sslcert", "sslkey", "sslrootcert", "sslcrl", "sslnegotiation"]);
  for (const key of [...url.searchParams.keys()]) {
    if (tlsOptions.has(key.toLowerCase())) url.searchParams.delete(key);
  }
  const ca = typeof env.PORTAL_DATABASE_CA_PEM === "string"
    ? env.PORTAL_DATABASE_CA_PEM.trim().replace(/\\n/g, "\n") : "";
  return {
    connectionString: url.toString(),
    ssl: { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
  };
}

export function monetaryAmountMatches(actual, expected) {
  // No coercion from missing values, booleans, arrays, scientific notation,
  // or more than two decimal places.
  function cents(value) {
    if (typeof value !== "number" && typeof value !== "string") return null;
    const normalized = String(value);
    if (normalized.length > 19 || !/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
    const [whole, fraction = ""] = normalized.split(".");
    const n = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
    return n > 0n && n <= BigInt(Number.MAX_SAFE_INTEGER) ? n : null;
  }
  const a = cents(actual), b = cents(expected);
  return a !== null && b !== null && a === b;
}

export function paymentCredentialsMatch(payment, credentials, signedMerchantId) {
  const raw = payment?.raw;
  if (!raw || typeof raw.sandboxMode !== "boolean") return false;
  return credentials.some((credential) =>
    credential.sandboxMode === raw.sandboxMode &&
    (!raw.paylabsMerchantId || credential.merchantId === raw.paylabsMerchantId) &&
    (!signedMerchantId || credential.merchantId === signedMerchantId)
  );
}

export function matchesDocumentSignature(bytes, mimeType) {
  const b = Buffer.from(bytes);
  if (mimeType === "image/jpeg") return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (mimeType === "image/png") return b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (mimeType === "application/pdf") return b.length >= 5 && b.subarray(0, 5).toString("ascii") === "%PDF-";
  return false;
}

export function createBoundedRateLimiter({max, windowMs, capacity = 10000}) {
  const buckets = new Map();
  return (key, now = Date.now()) => {
    // Prune expired records; do not evict active buckets to bypass a limit.
    if (buckets.size >= capacity) {
      for (const [k, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(k);
    }
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (!bucket && buckets.size >= capacity) return false;
      bucket = {count: 0, resetAt: now + windowMs};
      buckets.set(key, bucket);
    }
    if (bucket.count >= max) return false;
    bucket.count++;
    return true;
  };
}
