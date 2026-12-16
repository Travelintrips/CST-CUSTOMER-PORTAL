// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Use the real pg Pool and callback handling, with every network handshake stubbed.
const handshake = vi.hoisted(() => vi.fn());
vi.mock("pg", async (importOriginal) => {
  const { default: pg } = await importOriginal<typeof import("pg")>();
  pg.Client.prototype.connect = function (callback?: (err?: Error) => void) {
    const result = handshake().then(() => this);
    if (callback) return void result.then(() => callback(), callback);
    return result;
  };
  return { default: pg };
});
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: (path: string, encoding: BufferEncoding) =>
      String(path).replaceAll("\\", "/").endsWith("/opt/cst-dev-finance-tls/supabase-root-2021.crt")
        ? "offline-ca"
        : fs.readFileSync(path, encoding),
  };
});

const direct = "postgresql://postgres@db.xssrfshdrtdfupgqwfdw.supabase.co:5432/postgres";
const authError = (code: string) => Object.assign(new Error("login rejected"), { code });

beforeEach(() => {
  vi.resetModules();
  handshake.mockReset();
  vi.stubEnv("APP_ENV", "development");
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("CUSTOMER_PORTAL_DEV_DIRECT_IPV6", "true");
  vi.stubEnv("SUPABASE_DATABASE_URL_DEV", direct);
});
afterEach(() => vi.unstubAllEnvs());

describe("DEV direct database authentication failures", () => {
  it.each(["28P01", "28000"])("latches %s across readiness, pool and dedicated clients", async code => {
    handshake.mockRejectedValue(authError(code));
    const db = await import("../server/db.mjs");
    const calls = await Promise.allSettled([
      ...Array.from({ length: 8 }, () => db.checkDatabase()),
      db.createDedicatedDatabaseClient().connect(),
    ]);
    expect(calls.every(call => call.status === "rejected")).toBe(true);
    await expect(db.checkDatabase()).rejects.toThrow("DEV_DATABASE_LOGIN_REJECTED_RELOAD_REQUIRED");
    expect(handshake).toHaveBeenCalledTimes(1);
    await db.closeDatabase();
  });

  it("preserves TLS and allows recovery after a transient network error", async () => {
    handshake.mockRejectedValueOnce(authError("ECONNRESET")).mockResolvedValue(undefined);
    const db = await import("../server/db.mjs");
    await expect(db.createDedicatedDatabaseClient().connect()).rejects.toMatchObject({ code: "ECONNRESET" });
    const client = db.createDedicatedDatabaseClient();
    expect(client.ssl).toMatchObject({ rejectUnauthorized: true, ca: "offline-ca" });
    await expect(client.connect()).resolves.toBe(client);
    expect(handshake).toHaveBeenCalledTimes(2);
    await db.closeDatabase();
  });

  it("accepts a new configuration on a fresh process", async () => {
    handshake.mockRejectedValueOnce(authError("28P01")).mockResolvedValue(undefined);
    const first = await import("../server/db.mjs");
    await expect(first.createDedicatedDatabaseClient().connect()).rejects.toMatchObject({code:"28P01"});
    await first.closeDatabase();
    vi.resetModules();
    const next = await import("../server/db.mjs");
    const client = next.createDedicatedDatabaseClient();
    await expect(client.connect()).resolves.toBe(client);
    expect(handshake).toHaveBeenCalledTimes(2);
    await next.closeDatabase();
  });

  it.each(["development", "production"])("does not change ordinary %s connections", async env => {
    vi.stubEnv("APP_ENV", env);
    vi.stubEnv("CUSTOMER_PORTAL_DEV_DIRECT_IPV6", "false");
    vi.stubEnv("SUPABASE_DATABASE_URL_DEV", "postgresql://test@localhost:5432/offline");
    vi.stubEnv("SUPABASE_DATABASE_URL", "postgresql://test@localhost:5432/offline");
    handshake.mockRejectedValue(authError("28P01"));
    const db = await import("../server/db.mjs");
    for (let i = 0; i < 2; i++) {
      await expect(db.createDedicatedDatabaseClient().connect()).rejects.toMatchObject({code:"28P01"});
    }
    expect(handshake).toHaveBeenCalledTimes(2);
    await db.closeDatabase();
  });
});
