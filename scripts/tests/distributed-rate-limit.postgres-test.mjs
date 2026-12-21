import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { createDistributedRateLimiter } from "../../server/distributed-rate-limit.mjs";

test("CP-006 actual PostgreSQL parallel claims, shared instances, reset and privilege isolation", async () => {
  // Never read operational DSNs or connect outside the disposable CI service.
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.CP006_ISOLATED_DB, "1");
  const options = { host: "127.0.0.1", port: 55432, database: "cp006_fixture", user: "cp006_fixture",
    password: "cp006-fixture-password", ssl: false, max: 6, connectionTimeoutMillis: 5000 };
  const a = new pg.Pool(options), b = new pg.Pool(options);
  const secret = "synthetic-fixture-rate-limit-key-only-32";
  try {
    const identity = await a.query("select current_database() as name, current_user as owner");
    assert.deepEqual(identity.rows[0], { name: "cp006_fixture", owner: "cp006_fixture" });
    const existing = await a.query("select to_regnamespace('portal_rate_limit') as ns");
    assert.equal(existing.rows[0].ns, null, "database must be pristine");
    await a.query(readFileSync(new URL("../../supabase/migrations/20261219190000_portal_distributed_rate_limit.sql", import.meta.url), "utf8"));
    const consumeA = createDistributedRateLimiter({ query: a.query.bind(a), secret });
    const consumeB = createDistributedRateLimiter({ query: b.query.bind(b), secret });
    const key = "password-login:email:fixture@example.invalid";
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) =>
      (i % 2 ? consumeA : consumeB)(key, 10, 900000)));
    assert.equal(results.filter(Boolean).length, 10);
    const buckets = await a.query("select attempts from portal_rate_limit.buckets");
    assert.deepEqual(buckets.rows, [{ attempts: 10 }]);
    assert.equal(await consumeB(key, 10, 900000), false);
    await a.query("update portal_rate_limit.buckets set reset_at = statement_timestamp() - interval '1 second'");
    assert.equal(await consumeA(key, 10, 900000), true);
    assert.equal((await a.query("select attempts from portal_rate_limit.buckets")).rows[0].attempts, 1);
    await a.query("create role cp006_fixture_untrusted");
    const privileges = await a.query("select has_schema_privilege('cp006_fixture_untrusted','portal_rate_limit','USAGE') as schema_usage, has_table_privilege('cp006_fixture_untrusted','portal_rate_limit.buckets','SELECT') as table_select");
    assert.deepEqual(privileges.rows[0], { schema_usage: false, table_select: false });
    await assert.rejects(async () => {
      const c = await a.connect();
      try {
        await c.query("set role cp006_fixture_untrusted");
        await c.query("select * from portal_rate_limit.buckets");
      } finally {
        await c.query("reset role").catch(() => {});
        c.release();
      }
    }, { code: "42501" });
  } finally {
    await Promise.all([a.end(), b.end()]);
  }
});
