// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Exercise pg-pool's own release and idle-error listeners without a network.
const handshake = vi.hoisted(() => vi.fn());
vi.mock("pg", async (original) => {
  const { default: pg } = await original<typeof import("pg")>();
  pg.Client.prototype.connect = function (callback?: (err?: Error) => void) {
    const result = handshake().then(() => this);
    if (callback) return void result.then(() => callback(), callback);
    return result;
  };
  return { default: pg };
});
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: (path: string, encoding: BufferEncoding) =>
      String(path).replaceAll("\\", "/").endsWith("/opt/cst-dev-finance-tls/supabase-root-2021.crt")
        ? "offline-ca"
        : fs.readFileSync(path, encoding),
  };
});

const direct = "postgresql://postgres@db.xssrfshdrtdfupgqwfdw.supabase.co:5432/postgres";
beforeEach(() => {
  vi.resetModules();
  handshake.mockReset().mockResolvedValue(undefined);
  vi.stubEnv("APP_ENV", "development");
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("CUSTOMER_PORTAL_DEV_DIRECT_IPV6", "true");
  vi.stubEnv("SUPABASE_DATABASE_URL_DEV", direct);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Customer Portal DEV idle database errors", () => {
  it.each([
    ["ETIMEDOUT", "DEV_DB_IDLE_CLIENT_TIMEOUT"],
    ["ECONNRESET", "DEV_DB_IDLE_CLIENT_REMOVED"],
    ["non-public-code", "DEV_DB_IDLE_CLIENT_REMOVED"],
  ])("discards an idle client after %s without retry or raw error logging", async (code, label) => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = await import("../server/db.mjs");
    try {
      const client = await db.pool.connect();
      client.release();
      expect(db.pool.idleCount).toBe(1);
      const error = Object.assign(new Error("private test detail"), { code });
      expect(() => client.emit("error", error)).not.toThrow();
      expect(db.pool.totalCount).toBe(0);
      expect(db.pool.idleCount).toBe(0);
      expect(log.mock.calls).toEqual([[label]]);
      expect(handshake).toHaveBeenCalledTimes(1);
      const fresh = await db.pool.connect();
      expect(fresh).not.toBe(client);
      fresh.release();
      expect(handshake).toHaveBeenCalledTimes(2);
    } finally {
      await db.closeDatabase();
    }
  });

  it("continues to surface a failed readiness check", async () => {
    const db = await import("../server/db.mjs");
    handshake.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "28P01" }));
    await expect(db.checkDatabase()).rejects.toMatchObject({ code: "28P01" });
    expect(handshake).toHaveBeenCalledTimes(1);
    await db.closeDatabase();
  });

  it.each(["pooler", "production", "disabled"])("leaves %s handling unchanged", async (scope) => {
    if (scope === "production") {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("SUPABASE_DATABASE_URL", direct);
    } else if (scope === "pooler") {
      vi.stubEnv("SUPABASE_DATABASE_URL_DEV", "postgresql://test@pooler.example.invalid/db");
    } else {
      vi.stubEnv("CUSTOMER_PORTAL_DEV_DIRECT_IPV6", "false");
    }
    const db = await import("../server/db.mjs");
    // The integration candidate safely evicts idle errors in all modes, without reconnecting.
    expect(db.pool.listenerCount("error")).toBe(1);
    await db.closeDatabase();
  });
});
