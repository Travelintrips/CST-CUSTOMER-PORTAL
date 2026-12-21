import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { tenantScopeSql } from "../../server/tenant-scope.mjs";

test("CP-008 isolated PostgreSQL checks cross-company reads, updates, revoked membership and reset-token RLS", async () => {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.CP006_ISOLATED_DB, "1");
  const client = new pg.Client({ host: "127.0.0.1", port: 55432, database: "cp006_fixture", user: "cp006_fixture",
    password: "cp006-fixture-password", ssl: false, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    const identity = await client.query("select current_database() as name, current_user as owner");
    assert.deepEqual(identity.rows[0], { name: "cp006_fixture", owner: "cp006_fixture" });
    assert.equal((await client.query("select to_regclass('public.portal_company_members') as existing")).rows[0].existing, null);
    await client.query("begin");
    await client.query("create table public.portal_company_members (portal_customer_id int, company_id int, is_active boolean)");
    await client.query("insert into public.portal_company_members values (42,7,true),(42,8,false),(43,8,true)");
    await client.query("create table public.cp008_fixture_orders (id int primary key, portal_customer_id int, customer_id int, company_id int, customer_email text, note text)");
    await client.query("insert into public.cp008_fixture_orders values (1,42,null,7,'fixture@example.invalid',null),(2,42,null,8,'fixture@example.invalid',null),(3,43,42,null,'fixture@example.invalid',null),(4,null,null,null,'fixture@example.invalid',null),(5,42,null,null,'other@example.invalid',null),(6,null,42,null,'other@example.invalid',null),(7,43,null,7,'other@example.invalid',null),(8,null,null,null,'',null),(9,42,null,8,null,null)");
    const scope = tenantScopeSql({ alias: "r", legacyOwner: "customer_id", emails: ["customer_email"] });
    const params = [42, "fixture@example.invalid", [7, 8]];
    const ids = async () => (await client.query("select id from public.cp008_fixture_orders r where " + scope + " order by id", params)).rows.map(x => x.id);
    assert.deepEqual(await ids(), [1,4,5,6,7]);
    const denied = await client.query("update public.cp008_fixture_orders r set note='fixture' where id=$4 and " + scope, [...params,2]);
    assert.equal(denied.rowCount, 0);
    const allowed = await client.query("update public.cp008_fixture_orders r set note='fixture' where id=$4 and " + scope, [...params,1]);
    assert.equal(allowed.rowCount, 1);
    await client.query("update public.portal_company_members set is_active=false where portal_customer_id=42 and company_id=7");
    assert.deepEqual(await ids(), [4,5,6]);
    const blank = await client.query("select id from public.cp008_fixture_orders r where " + scope + " order by id", [42,"",[7,8]]);
    assert.deepEqual(blank.rows.map(x => x.id), [5,6]);
    await client.query("rollback");

    await client.query("create role anon; create role authenticated; create table public.portal_customers(id bigint primary key)");
    await client.query(readFileSync(new URL("../../supabase/migrations/20260926213000_portal_password_reset_tokens.sql", import.meta.url), "utf8"));
    await client.query("grant select on public.portal_password_reset_tokens to public");
    await client.query(readFileSync(new URL("../../supabase/migrations/20261219203000_portal_password_reset_rls.sql", import.meta.url), "utf8"));
    assert.equal((await client.query("select relrowsecurity from pg_class where oid='public.portal_password_reset_tokens'::regclass")).rows[0].relrowsecurity, true);
    for (const role of ["anon", "authenticated"]) {
      const result = await client.query("select has_table_privilege($1,'public.portal_password_reset_tokens','SELECT') as can_read, has_table_privilege($1,'public.portal_password_reset_tokens','INSERT') as can_write", [role]);
      assert.deepEqual(result.rows[0], { can_read: false, can_write: false });
      await client.query("set role " + role);
      try {
        await assert.rejects(client.query("select * from public.portal_password_reset_tokens"), { code: "42501" });
      } finally {
        await client.query("reset role");
      }
    }
  } finally {
    await client.end();
  }
});

test("CP-010 service-request membership and parent locks prevent concurrent revocation and state change", async () => {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.CP006_ISOLATED_DB, "1");
  const config = { host:"127.0.0.1", port:55432, database:"cp006_fixture", user:"cp006_fixture",
    password:"cp006-fixture-password", ssl:false, connectionTimeoutMillis:5000 };
  const clients = [new pg.Client(config), new pg.Client(config)];
  const [a,b] = clients;
  let created = false;
  try {
    await Promise.all(clients.map(c=>c.connect()));
    for (const client of clients) {
      assert.deepEqual((await client.query("select current_database() as name, current_user as owner")).rows[0],
        { name:"cp006_fixture", owner:"cp006_fixture" });
    }
    for (const name of ["public.portal_company_members","public.cp010_service_fixture"]) {
      assert.equal((await a.query("select to_regclass($1) as existing",[name])).rows[0].existing,null);
    }
    await a.query("begin");
    await a.query("create table public.portal_company_members (portal_customer_id int, company_id int, is_active boolean)");
    await a.query("create table public.cp010_service_fixture (id int primary key, portal_customer_id int, customer_id int, company_id int, customer_email text, status text)");
    await a.query("insert into public.portal_company_members values (42,7,true),(43,8,true)");
    await a.query("insert into public.cp010_service_fixture values (1,42,42,7,'fixture@example.invalid','draft'),(2,42,42,8,'fixture@example.invalid','draft')");
    await a.query("commit");
    created = true;
    const scope = tenantScopeSql({legacyOwner:"customer_id",emails:["customer_email"],customerParam:2,companyParam:3,emailParam:4});
    const owned = id => a.query("select id,status from public.cp010_service_fixture where id=$1 and "+scope+" limit 1 for update",[id,42,[7],"fixture@example.invalid"]);
    await a.query("begin isolation level read committed");
    const locked = await a.query("select company_id from public.portal_company_members where portal_customer_id=$1 and is_active=true order by company_id for share",[42]);
    assert.deepEqual(locked.rows,[{company_id:7}]);
    assert.equal((await owned(1)).rowCount,1);
    assert.equal((await owned(2)).rowCount,0);
    await b.query("set lock_timeout='200ms'");
    await assert.rejects(b.query("update public.portal_company_members set is_active=false where portal_customer_id=42 and company_id=7"),{code:"55P03"});
    await assert.rejects(b.query("update public.cp010_service_fixture set status='submitted' where id=1"),{code:"55P03"});
    await a.query("commit");
    await b.query("update public.portal_company_members set is_active=false where portal_customer_id=42 and company_id=7");
    await b.query("update public.cp010_service_fixture set status='submitted' where id=1");
    assert.equal((await owned(1)).rowCount,0,"revoked membership must deny access even with stale company list");
  } finally {
    if (created) {
      await a.query("rollback").catch(()=>{});
      await a.query("drop table public.cp010_service_fixture, public.portal_company_members").catch(()=>{});
    }
    await Promise.allSettled(clients.map(c=>c.end()));
  }
});

test("CP-011 sales payment totals reject cross-company and missing ownership on company invoices", async () => {
  assert.equal(process.env.GITHUB_ACTIONS,"true");
  assert.equal(process.env.CP006_ISOLATED_DB,"1");
  const client = new pg.Client({host:"127.0.0.1",port:55432,database:"cp006_fixture",user:"cp006_fixture",
    password:"cp006-fixture-password",ssl:false,connectionTimeoutMillis:5000});
  await client.connect();
  try {
    assert.deepEqual((await client.query("select current_database() as name, current_user as owner")).rows[0],{name:"cp006_fixture",owner:"cp006_fixture"});
    assert.equal((await client.query("select to_regclass('public.payments') as existing")).rows[0].existing,null);
    await client.query("begin");
    await client.query("create table public.payments (ref_kind text, ref_id int, company_id int, amount numeric, status text)");
    const source = readFileSync(new URL("../../server/billing-operations.mjs",import.meta.url),"utf8");
    const section = source.split("async function loadPaymentTotals")[1].split("async function paymentsForInvoice")[0];
    const sql = section.split("`")[1];
    const {invoiceBalance} = await import("../../server/billing-money.mjs");
    const invoice = {grand_total:"100.00",amount_paid:"20.00",payment_status:"partial"};
    const totals = async () => (await client.query(sql,[101,7])).rows[0];
    await client.query("insert into public.payments values ('sales',101,7,20,'paid'),('sales',101,7,10,'pending'),('sales',102,8,100,'paid')");
    assert.equal(invoiceBalance(invoice,await totals()).available,7000n);
    await client.query("insert into public.payments values ('sales',101,8,5,'pending')");
    const mismatch = await totals();
    assert.equal(String(mismatch.invalid_amounts),"1");
    assert.throws(()=>invoiceBalance(invoice,mismatch),{statusCode:409});
    await client.query("update public.payments set company_id=null where ref_id=101 and company_id=8");
    const missing = await totals();
    assert.equal(String(missing.invalid_amounts),"1");
    assert.throws(()=>invoiceBalance(invoice,missing),{statusCode:409});
    await client.query("rollback");
  } finally { await client.end(); }
});
