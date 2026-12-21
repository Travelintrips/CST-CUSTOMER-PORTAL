import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";

test("CP-010 OTP consumption is single-use and expired newer challenges block fallback", async () => {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.CP006_ISOLATED_DB, "1");
  const config = {host:"127.0.0.1",port:55432,database:"cp006_fixture",user:"cp006_fixture",password:"cp006-fixture-password",ssl:false,connectionTimeoutMillis:5000};
  const clients = [new pg.Client(config),new pg.Client(config)];
  const source = readFileSync(new URL("../../server/auth-providers.mjs",import.meta.url),"utf8");
  try {
    await Promise.all(clients.map(c=>c.connect()));
    const [a,b] = clients;
    for (const client of clients) {
      const identity = await client.query('select current_database() as db, current_user as role');
      assert.deepEqual(identity.rows[0], {db:'cp006_fixture',role:'cp006_fixture'});
    }
    for (const table of ["portal_email_otp_codes","wa_otp_codes"]) {
      assert.equal((await a.query("select to_regclass($1) as existing",["public."+table])).rows[0].existing,null);
      await a.query("create table public."+table+" (id serial primary key, email text, phone text, purpose text, created_at timestamptz default clock_timestamp(), expires_at timestamptz, verified boolean default false, attempts int default 0, verify_token text, verify_token_hash text)");
      const start = source.indexOf("update public."+table+" as otp");
      assert.ok(start >= 0);
      const end = source.indexOf("`",start);
      const sql = source.slice(start,end);
      const insert = () => a.query("insert into public."+table+" (email,phone,purpose,expires_at) values ('fixture@example.invalid','620000','login',now()+interval '5 minutes') returning id");
      const params = id => table === "wa_otp_codes" ? [id,"synthetic-hash"] : [id];
      const first = (await insert()).rows[0].id;
      const results = await Promise.all([a.query(sql,params(first)),b.query(sql,params(first))]);
      assert.equal(results.reduce((n,r)=>n+r.rowCount,0),1);
      const old = (await insert()).rows[0].id;
      const newer = (await insert()).rows[0].id;
      await a.query("update public."+table+" set expires_at=now() where id=$1",[newer]);
      assert.equal((await b.query(sql,params(old))).rowCount,0);
      assert.equal((await b.query(sql,params(newer))).rowCount,0);
      // Both transactions use the exact advisory-lock SQL from the handler.
      const lockSql = source.match(/"([^"]*select pg_advisory_xact_lock\(hashtextextended\(\$1::text, 0\)\))"/)?.[1];
      assert.ok(lockSql);
      const lockKey = "customer-portal-otp:" + (table === "wa_otp_codes" ? "wa-login:620000" : "email:fixture@example.invalid");
      const pendingOld = (await insert()).rows[0].id;
      await a.query("begin");
      await b.query("begin");
      let waiting;
      try {
        await a.query("set transaction isolation level read committed");
        await b.query("set transaction isolation level read committed");
        await b.query("set local lock_timeout = '5s'");
        await a.query(lockSql,[lockKey]);
        waiting = b.query(lockSql,[lockKey]).then(() => ({ok:true}), error => ({ok:false,error}));
        let blocked = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          const locks = await a.query("select exists(select 1 from pg_locks where pid=$1 and locktype='advisory' and not granted) as waiting",[b.processID]);
          if (locks.rows[0].waiting) { blocked = true; break; }
          await new Promise(resolve=>setTimeout(resolve,20));
        }
        assert.ok(blocked,"verifier must wait for issuer's identity lock");
        const issued = (await insert()).rows[0].id;
        await a.query("commit");
        const acquired = await waiting;
        assert.equal(acquired.ok,true,acquired.error?.message);
        assert.equal((await b.query(sql,params(pendingOld))).rowCount,0);
        assert.equal((await b.query(sql,params(issued))).rowCount,1);
        await b.query("commit");
      } finally {
        await a.query("rollback");
        if (waiting) await waiting;
        await b.query("rollback");
      }
      if (table === "wa_otp_codes") {
        const login = source.split("export async function handleWaLogin")[1].split("export async function handleWaRegister")[0];
        const register = source.split("export async function handleWaRegister")[1].split("export async function handleWaTrustedLogin")[0];
        const claimSql = handler => {
          const start = handler.indexOf("update public.wa_otp_codes");
          assert.ok(start >= 0);
          return handler.slice(start, handler.indexOf("`", start));
        };
        const loginSql = claimSql(login);
        const registerSql = claimSql(register);
        const seed = async (purpose, hash, expired = false) => {
          const result = await a.query("insert into public.wa_otp_codes (phone,purpose,verified,verify_token_hash,expires_at) values ('620000',$1,true,$2,clock_timestamp()+($3 * interval '1 minute')) returning id", [purpose,hash,expired ? -1 : 5]);
          return result.rows[0].id;
        };
        const raceId = await seed("login","race-hash");
        const claims = await Promise.all([a.query(loginSql,[raceId,"race-hash"]),b.query(registerSql,["race-hash"])]);
        assert.equal(claims.reduce((n,r)=>n+r.rowCount,0),1);
        const wrongPurpose = await seed("other","wrong-purpose");
        assert.equal((await a.query(loginSql,[wrongPurpose,"wrong-purpose"])).rowCount,0);
        assert.equal((await b.query(registerSql,["wrong-purpose"])).rowCount,0);
        const expired = await seed("login","expired-hash",true);
        assert.equal((await a.query(loginSql,[expired,"expired-hash"])).rowCount,0);
        assert.equal((await b.query(registerSql,["expired-hash"])).rowCount,0);
        const rollbackId = await seed("login","rollback-hash");
        await a.query("begin");
        try {
          assert.equal((await a.query(loginSql,[rollbackId,"rollback-hash"])).rowCount,1);
        } finally {
          await a.query("rollback");
        }
        assert.equal((await b.query(registerSql,["rollback-hash"])).rowCount,1);
      }
      await a.query("drop table public."+table);
    }
  } finally { await Promise.allSettled(clients.map(c=>c.end())); }
});
