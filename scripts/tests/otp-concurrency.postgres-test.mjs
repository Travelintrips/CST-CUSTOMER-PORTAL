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
      await a.query("drop table public."+table);
    }
  } finally { await Promise.allSettled(clients.map(c=>c.end())); }
});
