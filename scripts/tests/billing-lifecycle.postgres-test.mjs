import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

// No active DSN, provider, storage request or runtime server is used.
test("CP-011 billing handlers exercise reservation, settlement, replay and rollback on disposable PostgreSQL", async () => {
  assert.equal(process.env.GITHUB_ACTIONS,"true");
  assert.equal(process.env.CP006_ISOLATED_DB,"1");
  assert.equal(process.env.APP_ENV,"test");
  assert.equal(process.env.NODE_ENV,"test");
  const dsn = "postgresql://cp006_fixture:cp006-fixture-password@127.0.0.1:55432/cp006_fixture";
  assert.equal(process.env.SUPABASE_DATABASE_URL_DEV,dsn);
  assert.notEqual(process.env.REPLIT_DEPLOYMENT,"1");
  const fixture = new pg.Client({connectionString:dsn,ssl:false,connectionTimeoutMillis:5000});
  let closeDatabase, created = false;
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
      create table public.portal_customers(id int primary key,role text,account_status text);
      create table public.portal_company_members(portal_customer_id int,company_id int,is_active boolean);
      create table public.activity_logs(actor_type text,actor_id text check(actor_id <> '77'),actor_name text,
        action text, old_value jsonb,new_value jsonb,description text,deduplication_key text);
      create unique index on public.activity_logs(deduplication_key) where deduplication_key is not null;
      create table public.portal_customer_notifications(portal_customer_id int,event_key text,type text,title text,message text,payload jsonb,
        unique(portal_customer_id,event_key));
      insert into public.portal_customers values(42,'customer','active'),(43,'customer','active'),(1,'admin','active');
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
  } finally {
    if (closeDatabase) await closeDatabase();
    if (created) await fixture.query("drop table public.portal_customer_notifications,public.activity_logs,public.payments,public.sales_documents,public.portal_company_members,public.portal_customers; drop type public.payment_status,public.sales_payment_status");
    await fixture.end();
  }
});
