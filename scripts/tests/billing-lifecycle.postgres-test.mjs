import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

// Only the disposable PostgreSQL service and a local DEV HTTP process are used. No provider calls.
test("CP-011 billing handlers exercise reservation, settlement, replay and rollback on disposable PostgreSQL", async () => {
  assert.equal(process.env.GITHUB_ACTIONS,"true");
  assert.equal(process.env.CP006_ISOLATED_DB,"1");
  assert.equal(process.env.APP_ENV,"test");
  assert.equal(process.env.NODE_ENV,"test");
  const dsn = "postgresql://cp006_fixture:cp006-fixture-password@127.0.0.1:55432/cp006_fixture";
  assert.equal(process.env.SUPABASE_DATABASE_URL_DEV,dsn);
  assert.notEqual(process.env.REPLIT_DEPLOYMENT,"1");
  const fixture = new pg.Client({connectionString:dsn,ssl:false,connectionTimeoutMillis:5000});
  let closeDatabase, created = false, runtime, runtimeExited;
  await fixture.connect();
  try {
    assert.deepEqual((await fixture.query("select current_database() as name,current_user as owner")).rows[0],{name:"cp006_fixture",owner:"cp006_fixture"});
    for (const name of ["sales_documents","payments","activity_logs","portal_customers","portal_company_members","portal_customer_notifications"]) {
      assert.equal((await fixture.query("select to_regclass($1) as existing",["public."+name])).rows[0].existing,null);
    }
    for (const name of ["payment_status","sales_payment_status"]) {
      assert.equal((await fixture.query("select to_regtype($1) as existing",["public."+name])).rows[0].existing,null);
    }
    await fixture.query(`
      begin;
      create type public.payment_status as enum ('pending','paid','expired','cancelled','failed');
      create type public.sales_payment_status as enum ('unpaid','partial','paid');
      create table public.sales_documents (
        id int primary key, doc_number text, kind text, status text, invoice_status text,
        payment_status public.sales_payment_status, amount_paid numeric(14,2),
        customer_id int, customer_name text, total_amount numeric(14,2), grand_total numeric(14,2),
        company_id int,due_date date,invoice_number text,invoice_date date,created_at timestamptz default now(),
        updated_at timestamptz default now(),notes text,proof_url text,payment_proof_token text,
        proof_uploaded_at timestamptz,proof_remarks text
      );
      create table public.payments (
        id serial primary key,ref_kind text,ref_id int,ref_doc_number text,amount numeric(14,2),
        status public.payment_status,provider text,company_id int,provider_order_id text,
        provider_merchant_trade_no text unique,payment_method text,payment_url text,raw jsonb,
        expired_at timestamptz,paid_at timestamptz,created_at timestamptz default now(),updated_at timestamptz default now()
      );
      create table public.portal_customers(id int primary key,role text,account_status text,name text,email text,phone text,company text,customer_type text,auth_version int default 0,avatar_url text,created_at timestamptz default now());
      create table public.portal_company_members(portal_customer_id int,company_id int,is_active boolean);
      create table public.activity_logs(actor_type text,actor_id text check(actor_id <> '77'),actor_name text,
        action text, old_value jsonb,new_value jsonb,description text,deduplication_key text);
      create unique index on public.activity_logs(deduplication_key) where deduplication_key is not null;
      create table public.portal_customer_notifications(portal_customer_id int,event_key text,type text,title text,message text,payload jsonb,
        unique(portal_customer_id,event_key));
      insert into public.portal_customers(id,role,account_status,name,email) values(42,'customer','active','Fixture A','a@example.invalid'),(43,'customer','active','Fixture B','b@example.invalid'),(1,'admin','active','Fixture admin','admin@example.invalid');
      insert into public.portal_company_members values(42,7,true),(43,8,true);
      insert into public.sales_documents(id,doc_number,kind,status,invoice_status,payment_status,amount_paid,customer_id,customer_name,total_amount,grand_total,company_id)
      values(101,'FIX-101','invoice','confirmed','invoiced','unpaid',0,42,'Fixture',100,100,7),
            (102,'FIX-102','invoice','confirmed','invoiced','unpaid',0,43,'Other',100,100,8);
      commit;
    `);
    created = true;
    const database = await import("../../server/db.mjs");
    closeDatabase = database.closeDatabase;
    // The disposable service has no TLS. Override only this test process's
    // verified loopback pool before its first connection, never application code.
    assert.equal(database.pool.options.connectionString,dsn);
    assert.equal(database.pool.totalCount,0);
    database.pool.options.ssl = false;
    assert.deepEqual((await database.query("select current_database() as name,current_user as owner")).rows[0],{name:"cp006_fixture",owner:"cp006_fixture"});
    const {handleCustomerInvoices,handleAdminPayments} = await import("../../server/billing-operations.mjs");
    const call = async (handler,options) => {
      let reply;
      await handler({...options,response:{},sendJson:(_r,status,body)=>{reply={status,body};},sendError:(_r,status,message)=>{reply={status,message};}});
      assert.ok(reply);
      return reply;
    };
    const customer = {id:42,role:"customer",name:"Fixture"};
    const admin = {id:1,role:"admin",name:"Fixture admin"};
    const reserve = (key,amount,user=customer,invoiceId=101) => call(handleCustomerInvoices,{request:{method:"POST",headers:{"idempotency-key":key},body:{amount}},user,invoiceId});
    const settle = (paymentId,user=admin,status="paid") => call(handleAdminPayments,{request:{method:"POST",headers:{},body:{status}},user,paymentId});
    const race = await Promise.all([reserve("fixture-race-a","60.00"),reserve("fixture-race-b","60.00")]);
    assert.deepEqual(race.map(x=>x.status).sort(),[201,409]);
    const winner = race.find(x=>x.status===201).body.payment;
    const key = winner.providerMerchantTradeNo;
    assert.equal((await reserve(key,"60.00")).body.replayed,true);
    assert.equal((await reserve(key,"59.00")).status,409);
    assert.equal((await reserve("fixture-denied","10.00",{id:43,role:"customer"})).status,404);
    assert.equal((await settle(winner.id)).status,200);
    assert.equal((await settle(winner.id)).body.replayed,true);
    const balance = async () => (await fixture.query("select amount_paid,payment_status from public.sales_documents where id=101")).rows[0];
    assert.deepEqual(await balance(),{amount_paid:"60.00",payment_status:"partial"});
    const other = (await reserve("fixture-rest","40.00")).body.payment;
    await assert.rejects(settle(other.id,{id:77,role:"admin"}),{code:"23514"});
    assert.deepEqual(await balance(),{amount_paid:"60.00",payment_status:"partial"});
    assert.equal((await fixture.query("select status from public.payments where id=$1",[other.id])).rows[0].status,"pending");
    assert.equal((await settle(other.id)).status,200);
    assert.deepEqual(await balance(),{amount_paid:"100.00",payment_status:"paid"});
    assert.equal((await fixture.query("select count(*)::int as n from public.activity_logs where action='sales_payment_status_changed'")).rows[0].n,2);
    const gateway = (await fixture.query("insert into public.payments(ref_kind,ref_id,ref_doc_number,amount,status,provider,company_id,provider_order_id,provider_merchant_trade_no,payment_url) values('sales',102,'FIX-102',10,'pending','paylabs',8,'gateway','fixture-gateway','https://example.invalid') returning id")).rows[0].id;
    await assert.rejects(settle(gateway),{statusCode:409});
    assert.equal((await fixture.query("select status from public.payments where id=$1",[gateway])).rows[0].status,"pending");

    // CP-013: actual HTTP dispatcher, signed JWT and authorization boundary.
    // Child receives a strict allowlist: no inherited active DB/storage/provider credentials.
    const secret = "cp013-synthetic-session-secret-never-use-outside-ci";
    process.env.SESSION_SECRET = secret;
    delete process.env.PORTAL_JWT_SECRET;
    const {createSession} = await import("../../server/session.mjs");
    const token = (id,email,role,auth_version=0) => createSession({id,email,role,auth_version});
    const aToken = token(42,"a@example.invalid","customer");
    const bToken = token(43,"b@example.invalid","customer");
    const adminToken = token(1,"admin@example.invalid","admin");
    const base = "http://127.0.0.1:18455";
    runtime = spawn(process.execPath,["--input-type=module","-e",`
      const db = await import("./server/db.mjs");
      if (db.databaseEnvironment !== "development" || db.pool.options.connectionString !== process.env.SUPABASE_DATABASE_URL_DEV || db.pool.totalCount !== 0) throw Error("unsafe test database");
      db.pool.options.ssl = false;
      await import("./server/index.mjs");
    `],{cwd:new URL("../../",import.meta.url),env:{
      PATH:process.env.PATH,HOME:process.env.HOME,
      APP_ENV:"test",NODE_ENV:"test",PORT:"18455",
      SESSION_SECRET:secret,SUPABASE_DATABASE_URL_DEV:dsn,
      PORTAL_RELEASE_ID:"cp013-isolated",CUSTOMER_PORTAL_WA_WORKER_ENABLED:"false",
      PORTAL_ALLOWED_ORIGINS:"http://127.0.0.1:5000",
      PORTAL_DRAIN_DELAY_MS:"0",PORTAL_SHUTDOWN_TIMEOUT_MS:"1000",
    },stdio:["ignore","ignore","ignore"]});
    runtimeExited = once(runtime,"exit");
    let ready = false;
    for(let i=0;i<80;i++){
      assert.equal(runtime.exitCode,null,"HTTP fixture exited before ready");
      try {
        const response = await fetch(base+"/api/readyz",{signal:AbortSignal.timeout(1000)});
        const body = await response.json();
        if(response.status===200 && body.releaseId==="cp013-isolated"){
          assert.equal(body.database,"connected");
          assert.equal(body.storageDegraded,true);
          ready=true; break;
        }
      } catch(error) {
        if(error.name==="AssertionError") throw error;
      }
      await delay(250);
    }
    assert.ok(ready,"disposable DEV HTTP runtime must become ready");
    const http = async (path,{jwt,method="GET",body,headers={}}={}) => {
      const response = await fetch(base+path,{method,redirect:"error",
        headers:{...(jwt?{Authorization:"Bearer "+jwt}:{}),...(body!==undefined?{"Content-Type":"application/json"}:{}),...headers},
        ...(body!==undefined?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(5000)});
      return {status:response.status,headers:response.headers,body:response.status===204?null:await response.json()};
    };
    const invoices="/api/portal/me/invoices";
    const adminPayments="/api/portal/admin/payments";
    const preflight=await http(invoices+"/102/payments",{method:"OPTIONS",headers:{Origin:"http://127.0.0.1:5000","Access-Control-Request-Method":"POST","Access-Control-Request-Headers":"authorization,content-type,idempotency-key"}});
    assert.equal(preflight.status,204);
    assert.equal(preflight.headers.get("access-control-allow-origin"),"http://127.0.0.1:5000");
    assert.ok(preflight.headers.get("access-control-allow-headers").toLowerCase().split(",").map(value=>value.trim()).includes("idempotency-key"));
    assert.equal((await http(invoices,{headers:{Origin:"https://untrusted.invalid"}})).status,403);
    assert.equal((await http(invoices)).status,401);
    assert.equal((await http(invoices,{jwt:aToken+"x"})).status,401);
    const listA=await http(invoices,{jwt:aToken});
    assert.equal(listA.status,200);
    assert.deepEqual(listA.body.map(row=>row.id),[101]);
    const listB=await http(invoices,{jwt:bToken});
    assert.equal(listB.status,200);
    assert.deepEqual(listB.body.map(row=>row.id),[102]);
    assert.equal((await http(invoices+"/102",{jwt:aToken})).status,404);
    assert.equal((await http(adminPayments,{jwt:aToken})).status,403);
    const reserveHttp=(jwt,id,key,amount)=>http(invoices+"/"+id+"/payments",{jwt,method:"POST",body:{amount},headers:{"Idempotency-Key":key}});
    assert.equal((await reserveHttp(aToken,102,"cp013-denied","20.00")).status,404);
    const payment=await reserveHttp(bToken,102,"cp013-http-reserve","20.00");
    assert.equal(payment.status,201);
    const replay=await reserveHttp(bToken,102,"cp013-http-reserve","20.00");
    assert.equal(replay.status,200);
    assert.equal(replay.body.replayed,true);
    assert.equal(replay.body.payment.id,payment.body.payment.id);
    const settleHttp=jwt=>http(adminPayments+"/"+payment.body.payment.id+"/status",{jwt,method:"POST",body:{status:"paid"}});
    assert.equal((await settleHttp(bToken)).status,403);
    assert.equal((await settleHttp(adminToken)).status,200);
    assert.equal((await settleHttp(adminToken)).body.replayed,true);
    assert.deepEqual((await fixture.query("select amount_paid,payment_status from public.sales_documents where id=102")).rows[0],{amount_paid:"20.00",payment_status:"partial"});
    await fixture.query("update public.portal_company_members set is_active=false where portal_customer_id=43");
    const revoked=await http(invoices,{jwt:bToken});
    assert.equal(revoked.status,200);
    assert.deepEqual(revoked.body,[]);
    assert.equal((await reserveHttp(bToken,102,"cp013-revoked","1.00")).status,404);
    await fixture.query("update public.portal_customers set auth_version=1 where id=43");
    assert.equal((await http(invoices,{jwt:bToken})).status,401);
    assert.equal((await http(invoices,{jwt:token(43,"b@example.invalid","customer",1)})).status,200);
    console.log("CP-013 HTTP acceptance: CORS, JWT, tenant scope, payment and admin authorization PASS");
  } finally {
    if(runtime && runtime.exitCode===null && runtime.signalCode===null) {
      runtime.kill("SIGTERM");
      await Promise.race([runtimeExited,delay(3000)]);
      if(runtime.exitCode===null && runtime.signalCode===null) {runtime.kill("SIGKILL"); await runtimeExited;}
    }
    if (closeDatabase) await closeDatabase();
    if (created) await fixture.query("drop table public.portal_customer_notifications,public.activity_logs,public.payments,public.sales_documents,public.portal_company_members,public.portal_customers; drop type public.payment_status,public.sales_payment_status");
    await fixture.end();
  }
});
