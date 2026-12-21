import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";

// Proof of a database-authenticated identity model, NOT a shared-table policy
// migration. The application currently uses a shared backend login.
test("CP-012 non-superuser RLS denies cross-company CRUD, spoofed context and revoked membership", async () => {
  assert.equal(process.env.GITHUB_ACTIONS,"true");
  assert.equal(process.env.CP006_ISOLATED_DB,"1");
  const config = {host:"127.0.0.1",port:55432,database:"cp006_fixture",ssl:false,connectionTimeoutMillis:5000};
  const admin = new pg.Client({...config,user:"cp006_fixture",password:"cp006-fixture-password"});
  const roleNames = ["cp012_fixture_a","cp012_fixture_b","cp012_fixture_unmapped"];
  const clients = roleNames.map(user=>new pg.Client({...config,user,password:"cp012-synthetic-only"}));
  let created = false;
  await admin.connect();
  try {
    assert.deepEqual((await admin.query("select current_database() as name,current_user as owner")).rows[0],{name:"cp006_fixture",owner:"cp006_fixture"});
    assert.equal((await admin.query("select to_regnamespace('cp012_fixture') as existing")).rows[0].existing,null);
    assert.equal((await admin.query("select count(*)::int n from pg_roles where rolname=any($1::text[])",[roleNames])).rows[0].n,0);
    // Exercise the read-only inventory itself on the disposable service.
    const inventory = await admin.query(readFileSync(new URL("../cp012-rls-inventory.sql",import.meta.url),"utf8"));
    assert.ok(inventory.some(result=>result.rows.some(row=>row.relation_name==="payments")));
    await admin.query(`
      begin;
      create role cp012_fixture_a login nosuperuser nobypassrls nocreaterole noinherit password 'cp012-synthetic-only';
      create role cp012_fixture_b login nosuperuser nobypassrls nocreaterole noinherit password 'cp012-synthetic-only';
      create role cp012_fixture_unmapped login nosuperuser nobypassrls nocreaterole noinherit password 'cp012-synthetic-only';
      create schema cp012_fixture;
      revoke all on schema cp012_fixture from public;
      create table cp012_fixture.login_map(login_name name primary key,customer_id int not null);
      create table cp012_fixture.memberships(customer_id int,company_id int,active boolean,primary key(customer_id,company_id));
      insert into cp012_fixture.login_map values ('cp012_fixture_a',42),('cp012_fixture_b',43);
      insert into cp012_fixture.memberships values (42,7,true),(43,8,true);
      create table cp012_fixture.records(id int primary key, company_id int, owner_id int, note text);
      insert into cp012_fixture.records values (1,7,42,'company a'),(2,8,42,'company b'),(3,null,42,'personal a'),(4,null,43,'personal b');
      create function cp012_fixture.can_access(target_company int,target_owner int)
      returns boolean language sql stable security definer set search_path=pg_catalog as $fn$
        select exists (
          select 1 from cp012_fixture.login_map l
           where l.login_name=session_user and (
             (target_company is null and target_owner=l.customer_id)
             or (target_company is not null and exists (
               select 1 from cp012_fixture.memberships m
                where m.customer_id=l.customer_id and m.company_id=target_company and m.active
             ))
           )
        )
      $fn$;
      revoke all on function cp012_fixture.can_access(int,int) from public;
      grant execute on function cp012_fixture.can_access(int,int) to cp012_fixture_a,cp012_fixture_b,cp012_fixture_unmapped;
      alter table cp012_fixture.records enable row level security;
      alter table cp012_fixture.records force row level security;
      create policy fixture_tenant on cp012_fixture.records
        for all to cp012_fixture_a,cp012_fixture_b,cp012_fixture_unmapped
        using (cp012_fixture.can_access(company_id,owner_id))
        with check (cp012_fixture.can_access(company_id,owner_id));
      grant usage on schema cp012_fixture to cp012_fixture_a,cp012_fixture_b,cp012_fixture_unmapped;
      grant select,insert,update,delete on cp012_fixture.records to cp012_fixture_a,cp012_fixture_b,cp012_fixture_unmapped;
      commit;
    `);
    created=true;
    await Promise.all(clients.map(c=>c.connect()));
    const [a,b,unmapped]=clients;
    for(let i=0;i<clients.length;i++){
      const role=(await clients[i].query("select session_user as login, current_user as role, rolsuper,rolbypassrls from pg_roles where rolname=current_user")).rows[0];
      assert.deepEqual(role,{login:roleNames[i],role:roleNames[i],rolsuper:false,rolbypassrls:false});
    }
    const ids=async c=>(await c.query("select id from cp012_fixture.records order by id")).rows.map(r=>r.id);
    assert.deepEqual(await ids(a),[1,3]);
    assert.deepEqual(await ids(b),[2,4]);
    assert.deepEqual(await ids(unmapped),[]);
    assert.equal((await a.query("update cp012_fixture.records set note='forbidden' where id=2")).rowCount,0);
    assert.equal((await a.query("delete from cp012_fixture.records where id=2")).rowCount,0);
    await assert.rejects(a.query("insert into cp012_fixture.records values(5,8,42,'forbidden')"),{code:"42501"});
    await assert.rejects(a.query("update cp012_fixture.records set company_id=8 where id=1"),{code:"42501"});
    await assert.rejects(unmapped.query("insert into cp012_fixture.records values(5,null,42,'forbidden')"),{code:"42501"});
    await assert.rejects(a.query("select * from cp012_fixture.login_map"),{code:"42501"});
    await assert.rejects(a.query("update cp012_fixture.memberships set active=true"),{code:"42501"});
    await assert.rejects(a.query("set role cp012_fixture_b"),{code:"42501"});
    await a.query("begin");
    await a.query("select set_config('portal.customer_id','43',true)");
    assert.deepEqual(await ids(a),[1,3]);
    assert.equal((await a.query("insert into cp012_fixture.records values(5,7,42,'allowed')")).rowCount,1);
    await a.query("rollback");
    assert.deepEqual(await ids(a),[1,3]);
    assert.equal((await a.query("update cp012_fixture.records set note='allowed' where id=1")).rowCount,1);
    await admin.query("update cp012_fixture.memberships set active=false where customer_id=42 and company_id=7");
    assert.deepEqual(await ids(a),[3]);
    assert.deepEqual(await ids(b),[2,4]);
    assert.equal((await a.query("delete from cp012_fixture.records where id=3")).rowCount,1);
  } finally {
    await Promise.allSettled(clients.map(c=>c.end()));
    if(created) await admin.query("drop schema cp012_fixture cascade; drop role cp012_fixture_a,cp012_fixture_b,cp012_fixture_unmapped");
    await admin.end();
  }
});
