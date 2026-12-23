import pg from "pg";
import { readFileSync } from "node:fs";
import { databaseConnectionConfig } from "./portal-security-contract.mjs";

const { Client, Pool } = pg;

const APP_ENV = process.env.APP_ENV ?? process.env.NODE_ENV ?? "development";
const isProduction =
  APP_ENV === "production" || process.env.NODE_ENV === "production" || process.env.REPLIT_DEPLOYMENT === "1";

const connectionCandidates = isProduction
  ? [
      ["SUPABASE_DATABASE_URL", process.env.SUPABASE_DATABASE_URL],
      ["SUPABASE_PG_URL", process.env.SUPABASE_PG_URL],
    ]
  : [
      ["SUPABASE_DATABASE_URL_DEV", process.env.SUPABASE_DATABASE_URL_DEV],
    ];

const selectedConnection = connectionCandidates.find(([, value]) => Boolean(value));
const connectionString = selectedConnection?.[1];
export const databaseEnvironment = isProduction ? "production" : "development";
export const databaseConnectionSource = selectedConnection?.[0] ?? null;

if (!connectionString) {
  throw new Error(
    isProduction
      ? "Customer Portal API production requires SUPABASE_DATABASE_URL or SUPABASE_PG_URL."
      : "Customer Portal API development requires SUPABASE_DATABASE_URL_DEV.",
  );
}

const requestedPoolSize = Math.max(
  1,
  Number(process.env.CUSTOMER_PORTAL_DB_POOL_SIZE ?? 4) || 4,
);
const effectivePoolSize = isProduction ? Math.min(2, requestedPoolSize) : Math.min(8, requestedPoolSize);

const commonConnectionOptions = {
  ...databaseConnectionConfig(connectionString),
  connectionTimeoutMillis: 10_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
  ssl: (() => {
    const parsed = new URL(connectionString);
    if (parsed.hostname !== "db.xssrfshdrtdfupgqwfdw.supabase.co")
      return databaseConnectionConfig(connectionString).ssl;
    if (parsed.username !== "postgres") throw Error("DEV_DIRECT_POSTGRES_USER_MISMATCH");
    return {
      rejectUnauthorized: true,
      ca: readFileSync("/opt/cst-dev-finance-tls/supabase-root-2021.crt", "utf8"),
      servername: "db.xssrfshdrtdfupgqwfdw.supabase.co",
    };
  })(),
};

// DEV direct connections share a static DSN for the lifetime of this process.
// Serialize handshakes (not queries) so concurrent probes cannot multiply a
// rejected login. A corrected DSN takes effect when the DEV service reloads.
const guardDevLogin = !isProduction && APP_ENV === "development" &&
  process.env.CUSTOMER_PORTAL_DEV_DIRECT_IPV6 === "true" &&
  commonConnectionOptions.ssl.servername === "db.xssrfshdrtdfupgqwfdw.supabase.co";

let loginRejected = false;
let previousHandshake = Promise.resolve();
class DevDirectClient extends Client {
  connect(callback) {
    const result = previousHandshake.then(async () => {
      if (loginRejected) {
        throw Object.assign(new Error("DEV_DATABASE_LOGIN_REJECTED_RELOAD_REQUIRED"), {
          code: "28P01",
        });
      }
      try {
        return await super.connect();
      } catch (error) {
        if (error?.code === "28P01" || error?.code === "28000") loginRejected = true;
        throw error;
      }
    });
    previousHandshake = result.then(() => {}, () => {});
    if (typeof callback !== "function") return result;
    result.then(() => callback(null), (error) => callback(error));
  }
}
const DatabaseClient = guardDevLogin ? DevDirectClient : Client;

export const pool = new Pool({
  ...(guardDevLogin ? { Client: DatabaseClient } : {}),
  ...commonConnectionOptions,
  max: effectivePoolSize,
  min: 0,
  idleTimeoutMillis: 30_000,
});

// pg-pool already evicts a failed idle client before emitting this event.
// Never log the error object (it includes the client) or reconnect here.
if (
  !isProduction && APP_ENV === "development" &&
  process.env.CUSTOMER_PORTAL_DEV_DIRECT_IPV6 === "true" &&
  commonConnectionOptions.ssl.servername === "db.xssrfshdrtdfupgqwfdw.supabase.co"
) {
  pool.on("error", (error) => {
    console.warn(error?.code === "ETIMEDOUT" ? "DEV_DB_IDLE_CLIENT_TIMEOUT" : "DEV_DB_IDLE_CLIENT_REMOVED");
  });
} else {
  pool.on("error", (error) => {
    console.warn("[customer-portal-api] idle database client removed", error?.code === "ETIMEDOUT" ? "timeout" : "connection_error");
  });
}

export function createDedicatedDatabaseClient() {
  return new DatabaseClient(commonConnectionOptions);
}

function isReadOnlySql(sql) {
  return /^\s*(select|show|with\b[^;]*\bselect\b)/i.test(String(sql ?? ""));
}

function isTransientPgError(error) {
  const code = String(error?.code ?? "");
  return ["ECONNRESET", "ETIMEDOUT", "EPIPE", "08000", "08001", "08003", "08006", "08007", "08P01", "57P01", "57P02", "57P03", "53300"].includes(code)
    || /connection|socket|timeout|terminating connection|server closed/i.test(String(error?.message ?? ""));
}

export async function query(text, values = []) {
  const attempts = isReadOnlySql(text) ? 3 : 1;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await pool.query(text, values);
    } catch (error) {
      lastError = error;
      if (!isTransientPgError(error) || attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
  throw lastError;
}

export async function checkDatabase() {
  await query("select 1 as ok");
  return true;
}

export async function closeDatabase() {
  await pool.end();
}
