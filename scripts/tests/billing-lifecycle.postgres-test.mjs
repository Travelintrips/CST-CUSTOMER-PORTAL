import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import {readFile} from "node:fs/promises";
import bcrypt from "bcryptjs";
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
    for (const name of ["users","sales_documents","payments","activity_logs","portal_customers","portal_company_members","portal_customer_notifications","portal_customer_profiles","customer_verification_documents","mkt_rfqs","mkt_rfq_lines","mkt_rfq_approvals","mkt_purchase_orders","logistic_orders","logistic_order_items","mkt_gateway_payments","rfq_activity_logs","mkt_po_shipments","mkt_purchase_order_lines","mkt_po_shipment_items","mkt_po_shipment_events","mkt_po_goods_receipts","mkt_po_goods_receipt_items","mkt_vendor_quotes","suppliers","mkt_vendor_quote_lines","mkt_po_payment_proofs","paylabs_configurations","paylabs_payment_methods"]) {
      assert.equal((await fixture.query("select to_regclass($1) as existing",["public."+name])).rows[0].existing,null);
    }
    for (const name of ["payment_status","sales_payment_status","payment_ref_kind","payment_provider","mkt_rfq_status","mkt_po_status"]) {
      assert.equal((await fixture.query("select to_regtype($1) as existing",["public."+name])).rows[0].existing,null);
    }
    await fixture.query(`
      begin;
      create type public.payment_status as enum ('pending','paid','expired','cancelled','failed');
      create type public.sales_payment_status as enum ('unpaid','partial','paid');
      create type public.payment_ref_kind as enum ('sales','purchase','logistic','trucking');
      create type public.sales_doc_kind as enum ('quote','order');
      create type public.sales_doc_status as enum ('draft','sent','confirmed','done','cancelled');
      create type public.sales_invoice_status as enum ('none','to_invoice','invoiced');
      create type public.payment_provider as enum ('paylabs');
      create type public.mkt_rfq_status as enum ('draft','submitted','cancelled','customer_review','quoted','awarded','quoting','expired');
      create table public.mkt_rfqs(id int primary key,rfq_number text,status public.mkt_rfq_status,company_id int,portal_customer_id int,buyer_email text,created_at timestamptz default now(),
        approval_status text default 'none',buyer_approval_level int,approval_requested_at timestamptz,approval_resolved_at timestamptz,updated_at timestamptz);
      create table public.mkt_rfq_lines(id int primary key,rfq_id int,vendor_catalog_item_id int,item_name text,item_description text,item_unit text,requested_qty numeric,target_price_per_unit numeric,notes text,sort_order int);
      create table public.mkt_rfq_approvals(id serial primary key,rfq_id int,approver_level int,status text,requested_at timestamptz default now(),responded_at timestamptz,response_notes text,approver_member_id int,responder_member_id int);
      create type public.mkt_po_status as enum ('in_transit','partially_delivered','delivered','completed','closed','cancelled','vendor_rejected','rejected_goods','issued','ready_to_ship');
      alter table public.mkt_rfqs add buyer_name text,add delivery_address text,add buyer_phone text,add proposed_quote_id int,add winning_quote_id int,add winner_selected_at timestamptz,add winner_selected_by text;
      create table public.mkt_purchase_orders(id serial primary key,rfq_id int,grand_total numeric,po_number text,status public.mkt_po_status,payment_term_code text,payment_due_at timestamptz,updated_at timestamptz,actual_completion_date date,quote_id int,company_id int,vendor_id int,total_amount numeric,tax_amount numeric,created_by text,vendor_name_snapshot text,vendor_address_snapshot text,payment_terms_snapshot text,payment_dp_percent numeric,payment_status text,incoterm_snapshot text,quotation_number_snapshot text,quotation_date_snapshot date,currency_snapshot text,payment_verified_at timestamptz,payment_verified_by text,payment_rejection_reason text,lead_time_days_snapshot int,vendor_token text,vendor_token_expires_at timestamptz,expected_completion_date date);
      create table public.mkt_po_shipments(id int primary key,po_id int,shipment_status text,actual_arrival timestamptz,actual_departure timestamptz,updated_at timestamptz);
      create table public.mkt_purchase_order_lines(id serial primary key,po_id int,item_name text,qty numeric,unit text,unit_price numeric,subtotal numeric,notes text);
      create table public.mkt_po_shipment_items(id int primary key,shipment_id int,po_line_id int,line_number int,qty numeric);
      create table public.mkt_po_shipment_events(id serial primary key,shipment_id int,event_type text,event_sequence int,note text,location text,latitude numeric,longitude numeric,actor_type text,actor_id text,idempotency_key text);
      create table public.mkt_po_goods_receipts(id serial primary key,shipment_id int,receipt_number text,receipt_type text,inspection_status text,received_by text,received_at timestamptz,notes text,idempotency_key text,created_at timestamptz default now(),unique(shipment_id,idempotency_key));
      create table public.mkt_po_goods_receipt_items(id serial primary key,goods_receipt_id int,shipment_item_id int,received_qty numeric,accepted_qty numeric,rejected_qty numeric,condition text,notes text);
      create table public.mkt_vendor_quotes(id int primary key,rfq_id int,vendor_id int,status text,requote_notes text,requote_round int,updated_at timestamptz,payment_term_code text,payment_terms text,payment_dp_percent numeric,incoterm text,quotation_number text,quotation_date date);
      create table public.suppliers(id int primary key,contact_email text,name text,address text,phone text,is_internal_vendor boolean);
      create table public.mkt_vendor_quote_lines(id serial primary key,quote_id int,rfq_line_id int,offered_qty numeric,offered_unit_price numeric,subtotal numeric,negotiated_unit_price numeric,negotiated_subtotal numeric,currency text,lead_time_days int,notes text);
      insert into public.mkt_rfqs(id,rfq_number,status,company_id,portal_customer_id,buyer_email) values
        (701,'RFQ-A','draft',7,42,'a@example.invalid'),
        (702,'RFQ-B','draft',8,42,'a@example.invalid'),
        (703,'RFQ-PERSONAL','draft',null,null,'a@example.invalid'),
        (704,'RFQ-OTHER-OWNER','draft',null,43,'a@example.invalid');
      create table public.logistic_orders(id int primary key,order_number text,portal_customer_id int,company_id int,email text,
        customer_quote_status text,customer_confirm_status text,customer_confirmed_at timestamptz,admin_approval_status text,operational_status text,
        quote_notes text,updated_at timestamptz,final_selling_price numeric,final_price numeric,approved_quote_id int,payment_status text,payment_proof_url text);
      create table public.logistic_order_items(id int primary key,order_id int,category text,service_name text,calculator_type text,input_data jsonb,calculation_result jsonb,subtotal numeric,created_at timestamptz,item_source text,vendor_catalog_item_id int,vendor_id int,service_type text,price_snapshot jsonb,calculation_input jsonb);
      create table public.mkt_gateway_payments(id int primary key,ref_kind public.payment_ref_kind,ref_id int,provider public.payment_provider,status public.payment_status,amount numeric,expired_at timestamptz,created_at timestamptz default now());
      create table public.mkt_po_payment_proofs(id serial primary key,po_id int,review_status text,ocr_amount numeric,expected_amount numeric,ocr_matches boolean,storage_path text,file_name text,mime_type text,ocr_confidence numeric,submitted_at timestamptz default now(),reviewed_by text,reviewed_at timestamptz,rejection_reason text);
      create table public.paylabs_configurations(id serial primary key,updated_at timestamptz);
      create table public.paylabs_payment_methods(code text,label text,description text,icon_url text,icon_enabled boolean,sort_order int,is_active boolean);
      insert into public.logistic_orders(id,order_number,portal_customer_id,company_id,email,customer_quote_status,final_selling_price,approved_quote_id,payment_status) values
        (601,'LOG-A',42,7,'a@example.invalid','pending_customer_approval',100,1,'pending'),
        (602,'LOG-PAY',42,7,'a@example.invalid','approved',100,2,'pending'),
        (603,'LOG-B',42,8,'a@example.invalid','pending_customer_approval',100,3,'pending');
      insert into public.mkt_gateway_payments values(1,'logistic',602,'paylabs','pending');
      create table public.sales_documents (
        id int primary key, doc_number text, kind public.sales_doc_kind, status public.sales_doc_status, invoice_status public.sales_invoice_status,
        payment_status public.sales_payment_status, amount_paid numeric(14,2),
        customer_id int, customer_name text, total_amount numeric(14,2), grand_total numeric(14,2),
        company_id int,due_date date,invoice_number text,invoice_date date,created_at timestamptz default now(),
        updated_at timestamptz default now(),notes text,proof_url text,payment_proof_token text,
        proof_uploaded_at timestamptz,proof_remarks text
      );
      create table public.payments (
        id serial primary key,ref_kind public.payment_ref_kind,ref_id int,ref_doc_number text,amount numeric(14,2),
        status public.payment_status,provider public.payment_provider,company_id int,provider_order_id text,
        provider_merchant_trade_no text unique,payment_method text,payment_url text,raw jsonb,
        expired_at timestamp,paid_at timestamp,created_at timestamp default now(),updated_at timestamp default now()
      );
      create table public.portal_customers(id int primary key,role text,account_status text,name text,email text,phone text,company text,customer_type text,auth_version int default 0,avatar_url text,created_at timestamptz default now(),password_hash text);
      create table public.users(id int primary key,email text,role text,system_role text,company_id int,status text,is_active boolean);
      insert into public.users values(1,'admin@example.invalid','super_admin','super_admin',null,'active',true),(77,'rollback@example.invalid','super_admin','super_admin',null,'active',true);
      create table public.portal_company_members(portal_customer_id int,company_id int,is_active boolean,id serial primary key,buyer_role text default 'requester',approval_level int);
      create table public.portal_customer_profiles(id int primary key,customer_id int);
      create table public.customer_verification_documents(id int primary key,profile_id int,file_url text);
      insert into public.portal_customer_profiles values(11,42),(12,43);
      insert into public.customer_verification_documents values
        (501,11,'customers/42/company-7/documents/ktp/fixture.pdf'),
        (502,12,'customers/43/company-8/documents/ktp/fixture.pdf'),
        (503,11,'customers/43/company-7/documents/ktp/mismapped.pdf'),
        (504,11,'customers/42/company-8/documents/ktp/mismapped.pdf'),
        (505,11,'customers/42/company-7/documents/order-documents/mismapped.pdf');
      create table public.activity_logs(id serial primary key,rfq_id int,mkt_rfq_id int,mkt_vendor_quote_id int,mkt_purchase_order_id int,actor_type text,actor_id text check(actor_id <> '77'),actor_name text,
        action text, old_value jsonb,new_value jsonb,description text,deduplication_key text);
      create unique index on public.activity_logs(deduplication_key) where deduplication_key is not null;
      create table public.rfq_activity_logs(rfq_id int,actor_type text,actor_id text,actor_name text,action text,description text);
      create table public.portal_customer_notifications(portal_customer_id int,event_key text,type text,title text,message text,payload jsonb,
        unique(portal_customer_id,event_key));
      insert into public.portal_customers(id,role,account_status,name,email) values(42,'customer','active','Fixture A','a@example.invalid'),(43,'customer','active','Fixture B','b@example.invalid'),(1,'admin','active','Fixture admin','admin@example.invalid'),(77,'admin','active','Rollback admin','rollback@example.invalid');
      insert into public.portal_company_members values(42,7,true),(43,8,true),(42,1,true),(43,3,true);
      insert into public.sales_documents(id,doc_number,kind,status,invoice_status,payment_status,amount_paid,customer_id,customer_name,total_amount,grand_total,company_id)
      values(101,'FIX-101','order','confirmed','invoiced','unpaid',0,42,'Fixture',100,100,1),
            (102,'FIX-102','order','confirmed','invoiced','unpaid',0,43,'Other',100,100,3);
      commit;
    `);
    created = true;
    const password = "cp014-synthetic-password";
    await fixture.query("update public.portal_customers set password_hash=$1 where id in (42,43)",[await bcrypt.hash(password,4)]);
    const database = await import("../../server/db.mjs");
    closeDatabase = database.closeDatabase;
    // The disposable service has no TLS. Override only this test process's
    // verified loopback pool before its first connection, never application code.
    assert.equal(database.pool.options.connectionString,dsn);
    assert.equal(database.pool.totalCount,0);
    database.pool.options.ssl = false;
    assert.deepEqual((await database.query("select current_database() as name,current_user as owner")).rows[0],{name:"cp006_fixture",owner:"cp006_fixture"});
    const {handleCustomerInvoices,handleAdminPayments,handleAdminInvoices} = await import("../../server/billing-operations.mjs");
    const call = async (handler,options) => {
      let reply;
      await handler({...options,response:{},sendJson:(_r,status,body)=>{reply={status,body};},sendError:(_r,status,message)=>{reply={status,message};}});
      assert.ok(reply);
      return reply;
    };
    const customer = {id:42,role:"customer",name:"Fixture"};
    const admin = {id:1,role:"admin",name:"Fixture admin",email:"admin@example.invalid"};
    const reserve = (key,amount,user=customer,invoiceId=101) => call(handleCustomerInvoices,{request:{method:"POST",headers:{"idempotency-key":key},body:{amount}},user,invoiceId});
    const settle = (paymentId,user=admin,status="paid") => call(handleAdminPayments,{request:{method:"POST",headers:{},body:{status}},user,paymentId});
    const race = await Promise.all([reserve("fixture-race-a","60.00"),reserve("fixture-race-b","60.00")]);
    assert.deepEqual(race.map(x=>x.status).sort(),[201,409]);
    const winner = race.find(x=>x.status===201).body.payment;
    const key = winner.providerMerchantTradeNo;
    assert.equal((await reserve(key,"60.00")).body.replayed,true);
    assert.equal((await reserve(key,"59.00")).status,409);
    // CP-019B: a reservation replay cannot acknowledge AR drift.
    await fixture.query("update public.sales_documents set amount_paid=1 where id=101");
    assert.equal((await reserve(key,"60.00")).status,409);
    assert.equal((await balanceAfterReplay()).amount_paid,"1.00");
    await fixture.query("update public.sales_documents set amount_paid=0 where id=101");
    async function balanceAfterReplay() {
      return (await fixture.query("select amount_paid from public.sales_documents where id=101")).rows[0];
    }
    assert.equal((await reserve("fixture-denied","10.00",{id:43,role:"customer"})).status,404);
    assert.equal((await settle(winner.id)).status,200);
    assert.equal((await settle(winner.id)).body.replayed,true);
    const balance = async () => (await fixture.query("select amount_paid,payment_status from public.sales_documents where id=101")).rows[0];
    assert.deepEqual(await balance(),{amount_paid:"60.00",payment_status:"partial"});
    const other = (await reserve("fixture-rest","40.00")).body.payment;
    await assert.rejects(settle(other.id,{id:77,role:"admin",email:"wrong@example.invalid"}),{statusCode:403});
    await assert.rejects(settle(other.id,{id:77,role:"admin",email:"rollback@example.invalid"}),{code:"23514"});
    assert.deepEqual(await balance(),{amount_paid:"60.00",payment_status:"partial"});
    assert.equal((await fixture.query("select status from public.payments where id=$1",[other.id])).rows[0].status,"pending");
    assert.equal((await settle(other.id)).status,200);
    assert.deepEqual(await balance(),{amount_paid:"100.00",payment_status:"paid"});
    assert.equal((await fixture.query("select count(*)::int as n from public.activity_logs where action='sales_payment_status_changed'")).rows[0].n,2);
    const gateway = (await fixture.query("insert into public.payments(ref_kind,ref_id,ref_doc_number,amount,status,provider,company_id,provider_order_id,provider_merchant_trade_no,payment_url) values('sales',102,'FIX-102',10,'pending','paylabs',3,'gateway','fixture-gateway','https://example.invalid') returning id")).rows[0].id;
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
      PORTAL_RATE_LIMIT_HMAC_KEY:"cp014-fixture-rate-limit-secret-only",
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
    // CP-014: password-authenticated HTTP session and private verification document boundaries.
    const auth="/api/portal/auth";
    const login=(email,pw)=>http(auth+"/login",{method:"POST",body:{email,password:pw}});
    const loggedIn=await login(" A@example.invalid ",password);
    assert.equal(loggedIn.status,200);
    assert.equal(loggedIn.body.user.id,42);
    assert.equal(loggedIn.body.user.password_hash,undefined);
    const sessionCookie=loggedIn.headers.getSetCookie().find(value=>value.startsWith("portal_session="));
    assert.ok(sessionCookie.includes("HttpOnly"));
    assert.ok(sessionCookie.includes("SameSite=Lax"));
    const cookie=sessionCookie.split(";")[0];
    assert.equal((await http(invoices,{headers:{Cookie:cookie}})).status,200);
    assert.equal((await login("a@example.invalid","wrong")).status,401);
    await fixture.query("update public.portal_customers set account_status='suspended' where id=43");
    assert.equal((await login("b@example.invalid",password)).status,401);
    assert.equal((await http(auth+"/set-cookie",{method:"POST",jwt:bToken})).status,401);
    await fixture.query("update public.portal_customers set account_status='active' where id=43");
    for(let i=0;i<7;i++) assert.equal((await login("a@example.invalid","wrong")).status,401);
    assert.equal((await login("a@example.invalid",password)).status,429);
    const exchange=await http(auth+"/set-cookie",{method:"POST",jwt:loggedIn.body.token});
    assert.equal(exchange.status,204);
    assert.ok(exchange.headers.getSetCookie().some(value=>value.startsWith("portal_session=")));
    const logout=await http(auth+"/logout",{method:"POST",headers:{Cookie:cookie}});
    assert.equal(logout.status,204);
    assert.ok(logout.headers.getSetCookie().some(value=>value.startsWith("portal_session=")&&value.includes("Max-Age=0")));
    const verification="/api/customer-verification";
    const signed=(id,jwt)=>http(verification+"/signed-url/"+id,{jwt});
    const remove=(id,jwt)=>http(verification+"/documents/"+id,{jwt,method:"DELETE"});
    assert.equal((await signed(501)).status,401);
    // Valid paths reach intentionally unconfigured storage (503); no remote call occurs.
    assert.equal((await signed(501,aToken)).status,503);
    assert.equal((await signed(502,bToken)).status,503);
    for(const id of [502,503,504,505]){
      assert.equal((await signed(id,aToken)).status,404);
      assert.equal((await remove(id,aToken)).status,404);
    }
    assert.equal((await fixture.query("select count(*)::int n from public.customer_verification_documents")).rows[0].n,5);
    // CP-015: legacy RFQ routes and logistics transitions, without gateway/storage calls.
    const rfqs="/api/mkt/portal/rfqs";
    const rfqList=await http(rfqs,{jwt:aToken});
    assert.equal(rfqList.status,200);
    assert.deepEqual(rfqList.body.data.map(row=>row.rfqId).sort((a,b)=>a-b),[701,703]);
    assert.equal((await http(rfqs+"/701",{jwt:aToken})).status,200);
    assert.equal((await http(rfqs+"/702",{jwt:aToken})).status,404);
    assert.equal((await http(rfqs+"/704",{jwt:aToken})).status,404);
    assert.equal((await http(rfqs+"/702/cancel",{jwt:aToken,method:"POST",body:{}})).status,404);
    assert.equal((await http(rfqs+"/702",{jwt:bToken})).status,200);
    const logistics="/api/logistic/orders";
    const quote=(jwt,number,approved,note)=>http(logistics+"/"+number+"/quote-response",{jwt,method:"POST",body:{approved,note}});
    assert.equal((await quote(aToken,"LOG-B",true)).status,404);
    const quoteRace=await Promise.all([quote(aToken,"LOG-A",true),quote(aToken,"LOG-A",false,"fixture revision")]);
    assert.deepEqual(quoteRace.map(result=>result.status).sort(),[200,409]);
    const finalQuote=(await fixture.query("select customer_quote_status from public.logistic_orders where id=601")).rows[0].customer_quote_status;
    assert.ok(["approved","revision_requested"].includes(finalQuote));
    assert.equal((await quote(aToken,"LOG-A",true)).status,409);
    const proof=(path)=>http(logistics+"/LOG-PAY/payment-proof",{jwt:aToken,method:"PATCH",body:{proofUrl:path}});
    for(const path of ["customers/43/company-7/documents/order-documents/a.pdf","customers/42/company-8/documents/order-documents/a.pdf","customers/42/company-7/documents/ktp/a.pdf"]){
      assert.equal((await proof(path)).status,400);
    }
    assert.equal((await proof("customers/42/company-7/documents/order-documents/a.pdf")).status,409);
    assert.deepEqual((await fixture.query("select status from public.mkt_gateway_payments where id=1")).rows[0],{status:"pending"});
    assert.deepEqual((await fixture.query("select payment_status,payment_proof_url from public.logistic_orders where id=602")).rows[0],{payment_status:"pending",payment_proof_url:null});
    await fixture.query("update public.portal_company_members set is_active=false where portal_customer_id=43");
    assert.equal((await http(rfqs+"/702",{jwt:bToken})).status,404);
    assert.equal((await quote(bToken,"LOG-B",true)).status,404);
    console.log("CP-015 RFQ isolation, logistic quote race and gateway preservation PASS");
    // CP-016: actual company approval, with authoritative role/member/level and a race.
    await fixture.query(`
      insert into public.portal_customers(id,role,account_status,name,email) values
        (44,'customer','active','Finance A','finance@example.invalid'),(45,'customer','active','Admin A','company-admin@example.invalid');
      insert into public.portal_company_members(portal_customer_id,company_id,is_active,buyer_role,approval_level)
        values(44,7,true,'finance',1),(45,7,true,'admin',2);
      update public.portal_company_members set buyer_role='admin',approval_level=3,is_active=true where portal_customer_id=43;
      update public.mkt_rfqs set buyer_approval_level=2 where id=701;
      insert into public.mkt_rfq_lines(id,rfq_id,item_name,requested_qty) values(1,701,'Synthetic item',1);
    `);
    const financeToken=token(44,"finance@example.invalid","customer");
    const companyAdminToken=token(45,"company-admin@example.invalid","customer");
    const approvalAction=(id,action,jwt)=>http(rfqs+"/"+id+"/"+action,{method:"POST",jwt,body:{notes:"synthetic decision"}});
    const requestApproval=await approvalAction(701,"submit",aToken);
    assert.equal(requestApproval.status,200);
    assert.equal(requestApproval.body.data.needsApproval,true);
    assert.equal((await approvalAction(701,"submit",aToken)).body.data.needsApproval,true);
    assert.deepEqual((await fixture.query("select status,approval_status from public.mkt_rfqs where id=701")).rows[0],{status:"draft",approval_status:"pending"});
    assert.equal((await fixture.query("select count(*)::int n from public.mkt_rfq_approvals where rfq_id=701")).rows[0].n,1);
    assert.deepEqual((await http(rfqs+"/pending-approvals",{jwt:aToken})).body.data,[]);
    assert.deepEqual((await http(rfqs+"/pending-approvals",{jwt:bToken})).body.data,[]);
    const inbox=await http(rfqs+"/pending-approvals",{jwt:financeToken});
    assert.equal(inbox.status,200);
    assert.equal(inbox.body.count,1);
    assert.equal(inbox.body.data[0].rfqId,701);
    assert.equal(inbox.body.data[0].pendingApproval.approverLevel,1);
    assert.equal((await approvalAction(701,"approve",aToken)).status,403);
    assert.equal((await approvalAction(701,"approve",bToken)).status,404);
    await fixture.query("update public.mkt_rfq_approvals set approver_level=2 where rfq_id=701");
    assert.equal((await approvalAction(701,"approve",financeToken)).status,403);
    await fixture.query("update public.mkt_rfq_approvals set approver_level=1, approver_member_id=(select id from public.portal_company_members where portal_customer_id=45) where rfq_id=701");
    assert.equal((await approvalAction(701,"approve",financeToken)).status,403);
    assert.deepEqual((await http(rfqs+"/pending-approvals",{jwt:financeToken})).body.data,[]);
    const pendingId=(await fixture.query("select id from public.mkt_rfq_approvals where rfq_id=701 and status='pending'")).rows[0].id;
    const stale=await http(rfqs+"/701/approve",{method:"POST",jwt:companyAdminToken,body:{expectedApprovalId:pendingId+1000}});
    assert.equal(stale.status,409);
    assert.equal((await fixture.query("select status from public.mkt_rfq_approvals where id=$1",[pendingId])).rows[0].status,"pending");
    console.log("CP049_STALE_APPROVAL_ID_FAIL_CLOSED_PASS");
    const decisions=await Promise.all([approvalAction(701,"approve",companyAdminToken),approvalAction(701,"reject",companyAdminToken)]);
    assert.deepEqual(decisions.map(x=>x.status).sort(),[200,409]);
    const result=(await fixture.query("select status,approval_status from public.mkt_rfqs where id=701")).rows[0];
    assert.deepEqual(result,result.approval_status==="approved"?{status:"submitted",approval_status:"approved"}:{status:"draft",approval_status:"rejected"});
    const audit=(await fixture.query("select status,responder_member_id from public.mkt_rfq_approvals where rfq_id=701")).rows[0];
    assert.equal(audit.status,result.approval_status);
    assert.equal(audit.responder_member_id,(await fixture.query("select id from public.portal_company_members where portal_customer_id=45")).rows[0].id);
    assert.equal((await fixture.query("select count(*)::int n from public.activity_logs where rfq_id=701 and action in ('rfq_approval_approved','rfq_approval_rejected')")).rows[0].n,1);
    await fixture.query("update public.portal_company_members set is_active=false where portal_customer_id in (43,45)");
    assert.equal((await approvalAction(701,"approve",companyAdminToken)).status,404);
    const duplicateReceipt=await http("/api/mkt/portal/shipments/1/goods-receipts",{jwt:aToken,method:"POST",headers:{"Idempotency-Key":"cp016-duplicate"},body:{receiptType:"full",items:[
      {shipmentItemId:1,receivedQty:5,acceptedQty:5},{shipmentItemId:1,receivedQty:5,acceptedQty:5}
    ]}});
    assert.equal(duplicateReceipt.status,400);
    console.log("CP-016 company approval authorization, request, decision race and duplicate receipt denial PASS");
    assert.equal((await signed(502,bToken)).status,404);
    assert.equal((await remove(502,bToken)).status,404);
    const revoked=await http(invoices,{jwt:bToken});
    assert.equal(revoked.status,200);
    assert.deepEqual(revoked.body,[]);
    assert.equal((await reserveHttp(bToken,102,"cp013-revoked","1.00")).status,404);
    await fixture.query("update public.portal_customers set auth_version=1 where id=43");
    assert.equal((await http(invoices,{jwt:bToken})).status,401);
    const staleExchange=await http(auth+"/set-cookie",{method:"POST",jwt:bToken});
    assert.equal(staleExchange.status,401);
    assert.equal(staleExchange.headers.get("set-cookie"),null);
    assert.equal((await http(invoices,{jwt:token(43,"b@example.invalid","customer",1)})).status,200);
    {
    // CP-017: quote rejection and receipt lifecycle through the local HTTP runtime.
    await fixture.query(`
      alter table public.activity_logs add constraint cp017_rollback check(description <> 'fixture rollback' and coalesce(deduplication_key,'') <> 'goods-receipt:1101:cp017-rollback');
      insert into public.mkt_rfqs(id,rfq_number,status,company_id,portal_customer_id,buyer_email,approval_status,proposed_quote_id) values
        (711,'RFQ-REJECT','customer_review',7,42,'a@example.invalid','pending',811),
        (712,'RFQ-OTHER','customer_review',8,43,'b@example.invalid','pending',812),
        (713,'RFQ-RECEIPT','awarded',7,42,'a@example.invalid','approved',null);
      insert into public.suppliers(id,contact_email,name,address) values(1,null,'Fixture vendor','Fixture address');
      insert into public.mkt_vendor_quotes(id,rfq_id,vendor_id,status,requote_round) values
        (811,711,1,'selected',null),(812,712,1,'selected',0),(813,711,1,'submitted',0);
      insert into public.mkt_purchase_orders(id,rfq_id,grand_total,po_number,status,payment_term_code) values(901,713,100,'PO-RECEIPT','in_transit','net_7');
      insert into public.mkt_purchase_order_lines values(1001,901,'Fixture goods',10);
      insert into public.mkt_po_shipments(id,po_id,shipment_status) values(1101,901,'arrived'),(1102,901,'arrived');
      insert into public.mkt_po_shipment_items values(1201,1101,1001,1,6),(1202,1102,1001,1,4);
      insert into public.mkt_po_shipment_events(shipment_id,event_type) values(1101,'pod_submitted');
    `);
    const rejectQuote=(id,reason,jwt=aToken)=>http(rfqs+"/"+id+"/customer-reject",{method:"POST",jwt,body:{reason}});
    assert.equal((await rejectQuote(712,"foreign")).status,404);
    assert.equal((await rejectQuote(711,"fixture rollback")).status,500);
    assert.deepEqual((await fixture.query("select status,proposed_quote_id from public.mkt_rfqs where id=711")).rows[0],{status:"customer_review",proposed_quote_id:811});
    assert.deepEqual((await fixture.query("select status,requote_round from public.mkt_vendor_quotes where id=811")).rows[0],{status:"selected",requote_round:null});
    const rejected=await rejectQuote(711,"fixture requote");
    assert.equal(rejected.status,200,JSON.stringify(rejected.body));
    assert.equal(rejected.body.data.rejected,true);
    assert.deepEqual((await fixture.query("select status,approval_status,proposed_quote_id from public.mkt_rfqs where id=711")).rows[0],{status:"quoted",approval_status:"rejected",proposed_quote_id:null});
    assert.deepEqual((await fixture.query("select status,requote_notes,requote_round from public.mkt_vendor_quotes where id=811")).rows[0],{status:"requote_requested",requote_notes:"fixture requote",requote_round:1});
    assert.equal((await rejectQuote(711,"fixture requote")).body.data.alreadyProcessed,true);
    assert.deepEqual((await fixture.query("select status from public.mkt_vendor_quotes where id in (812,813) order by id")).rows,[{status:"selected"},{status:"submitted"}]);
    assert.equal((await fixture.query("select count(*)::int n from public.activity_logs where rfq_id=711 and action='customer_rejected_quote'")).rows[0].n,1);
    const receive=(shipment,item,key,qty,receiptType,jwt=aToken)=>http("/api/mkt/portal/shipments/"+shipment+"/goods-receipts",{method:"POST",jwt,headers:{"Idempotency-Key":key},body:{receiptType,items:[{shipmentItemId:item,receivedQty:qty,acceptedQty:qty}]}});
    const poState=async()=>(await fixture.query("select status,payment_due_at from public.mkt_purchase_orders where id=901")).rows[0];
    assert.equal((await receive(1101,1201,"cp017-foreign",1,"partial",token(43,"b@example.invalid","customer",1))).status,404);
    assert.equal((await receive(1102,1202,"cp017-no-pod",4,"full")).status,409);
    assert.equal((await receive(1101,1201,"cp017-rollback",1,"partial")).status,500);
    assert.equal((await fixture.query("select count(*)::int n from public.mkt_po_goods_receipts")).rows[0].n,0);
    assert.deepEqual(await poState(),{status:"in_transit",payment_due_at:null});
    const partial=await receive(1101,1201,"cp017-partial",2,"partial");
    assert.equal(partial.status,200,JSON.stringify(partial.body));
    assert.equal(partial.body.data.alreadyProcessed,false);
    const replay=await receive(1101,1201,"cp017-partial",2,"partial");
    assert.equal(replay.status,200,JSON.stringify(replay.body));
    assert.equal(replay.body.data.alreadyProcessed,true);
    assert.equal(replay.body.data.receipt.id,partial.body.data.receipt.id);
    assert.equal((await receive(1101,1201,"cp017-partial",1,"partial")).status,409);
    assert.equal((await receive(1101,1201,"cp017-excess",5,"full")).status,409);
    assert.deepEqual(await poState(),{status:"partially_delivered",payment_due_at:null});
    const firstFull=await receive(1101,1201,"cp017-first-full",4,"full");
    assert.equal(firstFull.status,200,JSON.stringify(firstFull.body));
    assert.deepEqual(await poState(),{status:"partially_delivered",payment_due_at:null});
    await fixture.query("insert into public.mkt_po_shipment_events(shipment_id,event_type) values(1102,'pod_submitted')");
    const finalReceipts=await Promise.all([receive(1102,1202,"cp017-final",4,"full"),receive(1102,1202,"cp017-final",4,"full")]);
    for(const response of finalReceipts) assert.equal(response.status,200,JSON.stringify(response.body));
    assert.deepEqual(finalReceipts.map(r=>r.body.data.alreadyProcessed).sort(),[false,true]);
    const completed=await poState();
    assert.equal(completed.status,"completed");
    assert.ok(Math.abs(new Date(completed.payment_due_at).getTime()-Date.now()-7*86400000)<60000);
    assert.equal((await receive(1102,1202,"cp017-after-complete",1,"partial")).status,409);
    assert.deepEqual(await poState(),completed);
    assert.equal((await fixture.query("select count(*)::int n from public.mkt_po_goods_receipts")).rows[0].n,3);
    assert.equal((await fixture.query("select sum(accepted_qty)::int n from public.mkt_po_goods_receipt_items")).rows[0].n,10);
    assert.equal((await fixture.query("select count(*)::int n from public.activity_logs where mkt_purchase_order_id=901 and action='po_completed'")).rows[0].n,1);
    // Two independent shipments received concurrently must serialize on their shared PO.
    await fixture.query(`
      insert into public.mkt_purchase_orders(id,rfq_id,grand_total,po_number,status,payment_term_code) values(902,713,100,'PO-RACE','in_transit','net_7');
      insert into public.mkt_purchase_order_lines values(1002,902,'Race goods',10);
      insert into public.mkt_po_shipments(id,po_id,shipment_status) values(1103,902,'arrived'),(1104,902,'arrived');
      insert into public.mkt_po_shipment_items values(1203,1103,1002,1,6),(1204,1104,1002,1,4);
      insert into public.mkt_po_shipment_events(shipment_id,event_type) values(1103,'pod_submitted'),(1104,'pod_submitted');
    `);
    const siblingRace=await Promise.all([receive(1103,1203,"cp017-sibling-a",6,"full"),receive(1104,1204,"cp017-sibling-b",4,"full")]);
    for(const response of siblingRace) {
      assert.equal(response.status,200,JSON.stringify(response.body));
      assert.equal(response.body.data.alreadyProcessed,false);
    }
    const racePo=(await fixture.query("select status,payment_due_at from public.mkt_purchase_orders where id=902")).rows[0];
    assert.equal(racePo.status,"completed");
    assert.ok(Math.abs(new Date(racePo.payment_due_at).getTime()-Date.now()-7*86400000)<60000);
    assert.equal((await fixture.query("select count(*)::int n from public.activity_logs where mkt_purchase_order_id=902 and action='po_completed'")).rows[0].n,1);
    console.log("CP-017 quote rejection, rollback, receipt replay, sibling concurrency, POD and NET 7 completion PASS");
    }
    {
    // CP-018: approval is atomic, price snapshots are immutable and replay-safe.
    await fixture.query(`
      insert into public.mkt_rfqs(id,rfq_number,status,company_id,portal_customer_id,buyer_email,approval_status,proposed_quote_id) values
        (721,'RFQ-APPROVE','customer_review',7,42,'a@example.invalid','pending',821),
        (722,'RFQ-STALE','customer_review',7,42,'a@example.invalid','pending',822),
        (723,'RFQ-BAD-LINE','customer_review',7,42,'a@example.invalid','pending',823),
        (724,'RFQ-BAD-PRICE','customer_review',7,42,'a@example.invalid','pending',824),
        (725,'RFQ-BAD-TERM','customer_review',7,42,'a@example.invalid','pending',825),
        (726,'RFQ-ROLLBACK','customer_review',7,42,'a@example.invalid','pending',826),
        (727,'RFQ-FOREIGN','customer_review',8,43,'b@example.invalid','pending',827);
      insert into public.mkt_rfq_lines(id,rfq_id,item_name,item_unit,requested_qty,sort_order) values
        (21,721,'Approved fixture','pcs',3,1),(22,722,'Stale','pcs',3,1),(23,723,'Foreign line test','pcs',3,1),
        (24,724,'Bad price','pcs',3,1),(25,725,'Bad term','pcs',3,1),(26,726,'Rollback','pcs',3,1),(27,727,'Foreign','pcs',3,1);
      insert into public.mkt_vendor_quotes(id,rfq_id,vendor_id,status,payment_term_code,payment_dp_percent) values
        (821,721,1,'selected','dp_after_receipt',25),(822,722,1,'withdrawn','net_7',null),
        (823,723,1,'selected','net_7',null),(824,724,1,'selected','net_7',null),(825,725,1,'selected','invalid',null),
        (826,726,1,'selected','net_7',null),(827,727,1,'selected','net_7',null),(828,721,1,'submitted','net_7',null);
      insert into public.mkt_vendor_quote_lines(quote_id,rfq_line_id,offered_qty,offered_unit_price,subtotal,negotiated_unit_price,negotiated_subtotal,currency,lead_time_days) values
        (821,21,3,50,150,40,120,'IDR',2),(822,22,3,40,120,null,null,'IDR',2),
        (823,27,3,40,120,null,null,'IDR',2),(824,24,3,40,999,null,null,'IDR',2),
        (825,25,3,40,120,null,null,'IDR',2),(826,26,3,40,120,null,null,'IDR',2);
      alter table public.activity_logs add constraint cp018_rollback check(coalesce(deduplication_key,'') <> 'rfq:726:customer-approve');
    `);
    const approve=(id,jwt=aToken,expectedQuoteId)=>http(rfqs+"/"+id+"/customer-approve",{method:"POST",jwt,body:expectedQuoteId==null?{}:{expectedQuoteId}});
    // CP048: the UI's displayed proposal must still be the current proposal at the locked decision.
    assert.equal((await approve(721,aToken,828)).status,409);
    assert.equal((await http(rfqs+"/721/customer-reject",{method:"POST",jwt:aToken,body:{expectedQuoteId:828,reason:"stale fixture"}})).status,409);
    assert.equal((await fixture.query("select count(*)::int n from public.mkt_purchase_orders where rfq_id=721")).rows[0].n,0);
    assert.equal((await fixture.query("select status from public.mkt_rfqs where id=721")).rows[0].status,"customer_review");
    assert.equal((await approve(727)).status,404);
    for(const id of [722,723,724,725]) {
      const denied=await approve(id);
      assert.equal(denied.status,409,JSON.stringify(denied.body));
    }
    assert.equal((await approve(726)).status,500);
    assert.equal((await fixture.query("select count(*)::int n from public.mkt_purchase_orders where rfq_id between 721 and 727")).rows[0].n,0);
    assert.equal((await fixture.query("select count(*)::int n from public.mkt_rfqs where id between 721 and 727 and status='customer_review'")).rows[0].n,7);
    const edit=()=>http("/api/mkt/admin/rfqs/721/quotes/821/deal-price",{method:"PUT",jwt:adminToken,body:{lines:[{rfqLineId:21,dealUnitPrice:1}]}});
    assert.equal((await edit()).status,409);
    const race=await Promise.all([approve(721,aToken,821),approve(721,aToken,821)]);
    for(const response of race) assert.equal(response.status,200,JSON.stringify(response.body));
    assert.equal(race[0].body.data.poId,race[1].body.data.poId);
    assert.deepEqual(race.map(r=>Boolean(r.body.data.alreadyProcessed)).sort(),[false,true]);
    const poId=race[0].body.data.poId;
    assert.equal((await approve(721,aToken,828)).status,409);
    console.log("CP048_STALE_DISPLAYED_QUOTE_DECISION_REJECTED_WITHOUT_PO_PASS");
    const snapshot=(await fixture.query("select rfq_id,quote_id,company_id,status,grand_total,payment_term_code,payment_dp_percent,payment_status,currency_snapshot from public.mkt_purchase_orders where id=$1",[poId])).rows[0];
    assert.deepEqual(snapshot,{rfq_id:721,quote_id:821,company_id:7,status:"issued",grand_total:"120",payment_term_code:"dp_after_receipt",payment_dp_percent:"25",payment_status:"unpaid",currency_snapshot:"IDR"});
    assert.deepEqual((await fixture.query("select item_name,qty,unit,unit_price,subtotal from public.mkt_purchase_order_lines where po_id=$1",[poId])).rows,[{item_name:"Approved fixture",qty:"3",unit:"pcs",unit_price:"40",subtotal:"120"}]);
    assert.deepEqual((await fixture.query("select status,winning_quote_id from public.mkt_rfqs where id=721")).rows[0],{status:"awarded",winning_quote_id:821});
    assert.equal((await fixture.query("select status from public.mkt_vendor_quotes where id=828")).rows[0].status,"rejected");
    assert.equal((await fixture.query("select count(*)::int n from public.activity_logs where rfq_id=721 and action='customer_approved_quote'")).rows[0].n,1);
    assert.equal((await edit()).status,409);
    // Handover must count cleared funds, not submitted proofs or pending gateways.
    await fixture.query(`
      update public.mkt_purchase_orders set status='ready_to_ship' where id=${poId};
      insert into public.mkt_po_shipments(id,po_id,shipment_status) values(1121,${poId},'ready_to_ship');
      insert into public.mkt_po_payment_proofs(po_id,review_status,ocr_amount) values(${poId},'approved',29.99),(${poId},'submitted',100);
      insert into public.mkt_gateway_payments(id,ref_kind,ref_id,provider,status,amount) values(21,'purchase',${poId},'paylabs','pending',0.01);
    `);
    const depart=(key)=>http("/api/mkt/admin/shipments/1121/events",{method:"POST",jwt:adminToken,headers:{"Idempotency-Key":key},body:{eventType:"departed"}});
    assert.equal((await depart("cp018-dp-not-cleared")).status,409);
    assert.equal((await fixture.query("select shipment_status from public.mkt_po_shipments where id=1121")).rows[0].shipment_status,"ready_to_ship");
    await fixture.query("update public.mkt_gateway_payments set status='paid' where id=21");
    await fixture.query("update public.mkt_purchase_orders set payment_term_code='invalid' where id=$1",[poId]);
    assert.equal((await depart("cp018-invalid-term")).status,409);
    await fixture.query("update public.mkt_purchase_orders set payment_term_code='dp_after_receipt',payment_dp_percent=99.999 where id=$1",[poId]);
    assert.equal((await depart("cp018-invalid-dp")).status,409);
    await fixture.query("update public.mkt_purchase_orders set payment_dp_percent=25 where id=$1",[poId]);
    const departure=await depart("cp018-dp-cleared");
    assert.equal(departure.status,200,JSON.stringify(departure.body));
    assert.equal((await fixture.query("select shipment_status from public.mkt_po_shipments where id=1121")).rows[0].shipment_status,"in_transit");
    assert.equal((await fixture.query("select count(*)::int n from public.mkt_po_shipment_events where shipment_id=1121 and event_type='departed'")).rows[0].n,1);
    console.log("CP-018 award, immutable prices, PO snapshot, rollback, concurrent replay and cleared DP handover PASS");
    }
    {
    // CP-019: actual admin proof decisions and invoice/AR reconciliation.
    await fixture.query(`
      insert into public.mkt_purchase_orders(id,rfq_id,grand_total,po_number,status,payment_term_code,payment_dp_percent,payment_status) values
        (903,713,100,'PO-FINANCE','issued','dp_after_receipt',30,'proof_submitted'),
        (904,713,100,'PO-FOREIGN-PROOF','issued','net_7',null,'proof_submitted');
      insert into public.mkt_po_payment_proofs(id,po_id,review_status,ocr_amount,expected_amount,ocr_matches) values
        (1901,903,'submitted',30,30,true),(1902,904,'submitted',20,20,true);
      insert into public.mkt_gateway_payments(id,ref_kind,ref_id,provider,status,amount,expired_at,created_at) values
        (31,'purchase',903,'paylabs','pending',10,null,now()-interval '1 hour'),
        (32,'purchase',903,'paylabs','failed',10,now(),now());
    `);
    const basePayment="/api/mkt/admin/purchase-orders/903/payment";
    const review=(proofId,action="verify",jwt=adminToken)=>http(basePayment+"/"+action,{method:"POST",jwt,body:{proofId,reason:"fixture rejection"}});
    const view=()=>http(basePayment,{jwt:adminToken});
    assert.equal((await review(1901,"verify",aToken)).status,403);
    assert.equal((await review(undefined)).status,400);
    assert.equal((await review(1902)).status,409);
    const blocked=await view();
    assert.equal(blocked.status,200,JSON.stringify(blocked.body));
    assert.equal(blocked.body.data.paylabs.hasPendingPayment,true);
    assert.equal((await review(1901)).status,409);
    await fixture.query("update public.mkt_gateway_payments set status='failed' where id=31");
    const dpRace=await Promise.all([review(1901),review(1901)]);
    assert.deepEqual(dpRace.map(r=>r.status).sort(),[200,409]);
    const dp=dpRace.find(r=>r.status===200).body.data;
    assert.equal(dp.paymentStatus,"partially_paid");
    assert.equal(dp.paidAmount,30);
    assert.equal(dp.remainingAmount,70);
    await fixture.query(`insert into public.mkt_po_payment_proofs(id,po_id,review_status,ocr_amount,expected_amount,ocr_matches) values(1903,903,'submitted',70,70,true);
      alter table public.activity_logs add constraint cp019_rollback check(coalesce(deduplication_key,'') <> 'po-payment-verified:903:1903');`);
    assert.equal((await review(1901)).status,409);
    assert.equal((await review(1903)).status,500);
    assert.equal((await fixture.query("select review_status from public.mkt_po_payment_proofs where id=1903")).rows[0].review_status,"submitted");
    assert.equal((await fixture.query("select payment_status from public.mkt_purchase_orders where id=903")).rows[0].payment_status,"partially_paid");
    await fixture.query("alter table public.activity_logs drop constraint cp019_rollback");
    const settled=await review(1903);
    assert.equal(settled.status,200,JSON.stringify(settled.body));
    assert.equal(settled.body.data.paymentStatus,"paid");
    assert.equal(settled.body.data.paidAmount,100);
    assert.equal(settled.body.data.remainingAmount,0);
    assert.equal((await review(1903)).status,409);
    await fixture.query("insert into public.mkt_po_payment_proofs(id,po_id,review_status,ocr_amount,expected_amount,ocr_matches) values(1904,903,'submitted',1,1,true)");
    assert.equal((await review(1904)).status,409);
    assert.equal((await review(1904,"reject")).status,200);
    assert.equal((await fixture.query("select payment_status from public.mkt_purchase_orders where id=903")).rows[0].payment_status,"paid");
    assert.equal((await fixture.query("select sum(ocr_amount)::int n from public.mkt_po_payment_proofs where po_id=903 and review_status='approved'")).rows[0].n,100);
    assert.equal((await fixture.query("select count(*)::int n from public.activity_logs where mkt_purchase_order_id=903 and action in ('po_payment_verified','po_payment_partially_verified')")).rows[0].n,2);
    // A paid replay must not acknowledge an inconsistent invoice as reconciled.
    const paidInvoicePayment=(await fixture.query("select id from public.payments where ref_kind='sales' and ref_id=101 and status='paid' order by id limit 1")).rows[0].id;
    await fixture.query("update public.sales_documents set amount_paid=99 where id=101");
    await assert.rejects(settle(paidInvoicePayment),{statusCode:409});
    assert.equal((await reserve(key,"60.00")).status,409);
    assert.equal((await fixture.query("select amount_paid from public.sales_documents where id=101")).rows[0].amount_paid,"99.00");
    await fixture.query("update public.sales_documents set amount_paid=100 where id=101");
    assert.equal((await settle(paidInvoicePayment)).body.replayed,true);
    // No GL schema assumed: verify recorded AR totals against actual paid rows.
    const reconciled=(await fixture.query(`select s.id,s.amount_paid::numeric=coalesce(sum(p.amount) filter(where p.status='paid' and p.company_id is not distinct from s.company_id),0) as matches
      from public.sales_documents s left join public.payments p on p.ref_kind='sales' and p.ref_id=s.id group by s.id order by s.id`)).rows;
    assert.ok(reconciled.length>=2 && reconciled.every(row=>row.matches));
    // A payment assigned to the wrong company is visible as an anomaly, but
    // must never display that other company's invoice metadata as its own.
    await fixture.query("update public.payments set company_id=1 where id=$1",[gateway]);
    try {
      const mismatches = await call(handleAdminPayments,{request:{method:"GET"},user:admin});
      const mismatch = mismatches.body.items.find(item=>item.id===gateway);
      assert.equal(mismatch.reconciliationRequired,true);
      assert.equal(mismatch.invoiceNumber,null);
      assert.equal(mismatch.customerName,null);
    } finally {
      await fixture.query("update public.payments set company_id=3 where id=$1",[gateway]);
    }
    console.log("CP-019B AR replay drift and cross-company reconciliation projection PASS");
    // CP-019C: simulate the paired canonical refund ledger AFTER all legacy
    // acceptance assertions. Portal is a read/AR consumer, not refund owner.
    await fixture.query(`
      create table public.customer_portal_payment_refunds(payment_id int,company_id int,sales_document_id int,amount numeric(14,2),journal_entry_id int unique);
      create table public.customer_portal_credit_notes(sales_document_id int primary key,company_id int,amount numeric(14,2),journal_entry_id int);
      create table public.tax_rules(id int primary key,company_id int,tax_rate numeric);
      alter table public.sales_documents add column product_scope text,add column tax_rate_id int,add column tax_treatment text,add column tax_amount numeric,add column payment_term_days int;
      create table public.customer_payment_finance_events(id serial primary key,source_project text,source_payment_id int,event_type text,correlation_id text,company_id int,customer_id int,sales_document_id int,amount numeric,currency text,payment_method text,payment_provider text,provider_reference text,paid_at timestamptz,confirmed_at timestamptz,schema_version int,product_scope text,service_scope text,tax_rule_id int,tax_rate numeric,tax_amount numeric,tax_treatment text,unique(source_project,source_payment_id,event_type));
      create table public.sales_document_lines(id int primary key,document_id int,product_id int,name text,description text,quantity numeric,unit_price numeric,subtotal numeric,sales_uom_id int,base_qty numeric,meta jsonb,product_scope text,service_scope text);
      insert into public.sales_documents(id,doc_number,kind,status,invoice_status,payment_status,amount_paid,customer_id,customer_name,total_amount,grand_total,company_id)
        values(103,'CP019C-REFUND','order','confirmed','invoiced','unpaid',0,42,'Fixture owner',100,100,1);
    `);
    try{
      const original=await reserve("cp019c-refunded-original","100.00",customer,103);
      assert.equal(original.status,201);
      const rp=original.body.payment.id;
      assert.equal((await settle(rp)).status,200);
      // Fixture represents a committed canonical full refund; actual posting
      // and bank evidence tested in paired CST-SUPER-APP CI, not fabricated here.
      await fixture.query("insert into public.customer_portal_payment_refunds values($1,1,103,30,9001),($1,1,103,20,9002)",[rp]);
      await fixture.query("update public.sales_documents set amount_paid=50,payment_status='partial' where id=103; insert into public.customer_portal_credit_notes values(103,1,20,9003)");
      const detail=await call(handleCustomerInvoices,{request:{method:"GET"},user:customer,invoiceId:103});
      assert.equal(detail.status,200);
      assert.equal(detail.body.outstanding,30);
      assert.equal(detail.body.creditNoteAmount,20);
      assert.equal(detail.body.netInvoiceAmount,80);
      assert.equal(detail.body.payments.filter(p=>p.id===rp).length,1);
      assert.equal(detail.body.payments.find(p=>p.id===rp).refundStatus,"partially_refunded");
      assert.equal(detail.body.payments.find(p=>p.id===rp).refundedAmount,50);
      assert.equal((await reserve("cp019c-refunded-original","100.00",customer,103)).status,409);
      await assert.rejects(settle(rp),{statusCode:409});
      const replacement=await reserve("cp019c-new-after-refund","30.00",customer,103);
      assert.equal(replacement.status,201);
      assert.equal((await reserve("cp019c-overbook-after-refund","1.00",customer,103)).status,409);
      await fixture.query("update public.customer_portal_payment_refunds set company_id=8 where payment_id=$1",[rp]);
      assert.equal((await reserve("cp019c-mismatch-after-refund","1.00",customer,103)).status,409);
      await fixture.query("update public.customer_portal_payment_refunds set company_id=1 where payment_id=$1",[rp]);
      assert.equal((await settle(replacement.body.payment.id)).status,200);
      assert.deepEqual((await fixture.query("select amount_paid,payment_status from public.sales_documents where id=103")).rows[0],{amount_paid:"80.00",payment_status:"paid"});
      console.log("CP019D_PORTAL_PARTIAL_REFUND_CREDIT_NOTE_NET_AR_REPLAY_COMPANY_PASS");
      await fixture.query("insert into public.sales_documents(id,doc_number,kind,status,invoice_status,payment_status,amount_paid,customer_id,customer_name,total_amount,grand_total,company_id,product_scope,tax_rate_id,tax_treatment,tax_amount) values(104,'CP019D-MANUAL','order','confirmed','invoiced','unpaid',0,42,'Fixture owner',90,100,1,'goods',44,'exclusive',10)");
      const mp=await reserve("cp019d-manual-event","40.00",customer,104);
      assert.equal(mp.status,201);
      process.env.CUSTOMER_PORTAL_FINANCE_MODE="central";
      process.env.CUSTOMER_PORTAL_ATOMIC_ACCOUNTING_POST_DEV="true";
      try { await assert.rejects(settle(mp.body.payment.id), {statusCode:409,message:"Dua pemilik posting Finance tidak boleh aktif bersamaan."}); }
      finally { delete process.env.CUSTOMER_PORTAL_ATOMIC_ACCOUNTING_POST_DEV; }
      assert.equal((await fixture.query("select status from public.payments where id=$1",[mp.body.payment.id])).rows[0].status,"pending");
      console.log("CP051_DUAL_POSTING_OWNER_DENIED_PASS");
      await assert.rejects(settle(mp.body.payment.id),{statusCode:409});
      assert.equal((await fixture.query("select status from public.payments where id=$1",[mp.body.payment.id])).rows[0].status,"pending");
      assert.equal((await fixture.query("select amount_paid from public.sales_documents where id=104")).rows[0].amount_paid,"0.00");
      // The first failure above proves missing schema fails closed. Install
      // the exact draft issuance DDL plus protected synthetic refund/credit projections.
      await fixture.query(await readFile(new URL("../../docs/cp021-customer-portal-invoice-event-DRAFT.sql",import.meta.url),"utf8"));
      await fixture.query("alter table public.customer_portal_payment_refunds enable row level security; alter table public.customer_portal_payment_refunds force row level security; alter table public.customer_portal_credit_notes enable row level security; alter table public.customer_portal_credit_notes force row level security");
      await assert.rejects(settle(mp.body.payment.id),{statusCode:409}); // still missing tax configuration
      await fixture.query("insert into public.tax_rules values(44,1,.1)");
      console.log("CP022_PORTAL_MISSING_MIGRATION_FAIL_CLOSED_PASS");
      await fixture.query("alter table public.customer_payment_finance_events add constraint cp019d_inject_rollback check (amount<0)");
      await assert.rejects(settle(mp.body.payment.id),{statusCode:409});
      assert.equal((await fixture.query("select status from public.payments where id=$1",[mp.body.payment.id])).rows[0].status,"pending");
      await fixture.query("alter table public.customer_payment_finance_events drop constraint cp019d_inject_rollback");
      assert.equal((await settle(mp.body.payment.id)).status,200);
      assert.equal((await settle(mp.body.payment.id)).body.replayed,true);
      const event=(await fixture.query("select source_payment_id,company_id,sales_document_id,amount::text,currency,payment_method,payment_provider,provider_reference,correlation_id from public.customer_payment_finance_events")).rows;
      assert.deepEqual(event,[{source_payment_id:mp.body.payment.id,company_id:1,sales_document_id:104,amount:"40.00",currency:"IDR",payment_method:"portal_manual",payment_provider:"portal_manual",provider_reference:"cp019d-manual-event",correlation_id:"customer_portal:payment:"+mp.body.payment.id+":payment_confirmed"}]);
      console.log("CP019D_MANUAL_FINANCE_EVENT_ATOMIC_REPLAY_ROLLBACK_PASS");
      // CP-021: actual producer, immutable issuance event and rollback before any payment.
      await fixture.query("insert into public.sales_documents(id,doc_number,kind,status,invoice_status,payment_status,amount_paid,customer_id,customer_name,total_amount,grand_total,company_id,product_scope,tax_rate_id,tax_treatment,tax_amount) values(106,'CP021-ISSUE','order','confirmed','to_invoice','unpaid',0,42,'Fixture owner',90,100,1,'goods',44,'exclusive',10)");
      const issue=()=>call(handleAdminInvoices,{request:{method:"POST",body:{action:"mark_invoiced"}},user:admin,invoiceId:106});
      await fixture.query("alter table public.customer_portal_invoice_finance_events add constraint fixture_failure check(gross_amount<0)");
      await assert.rejects(issue(),{statusCode:409});
      assert.equal((await fixture.query("select invoice_status from public.sales_documents where id=106")).rows[0].invoice_status,"to_invoice");
      await fixture.query("alter table public.customer_portal_invoice_finance_events drop constraint fixture_failure");
      assert.equal((await issue()).status,200);
      assert.equal((await issue()).status,200);
      assert.deepEqual((await fixture.query("select sales_document_id,company_id,correlation_id,gross_amount::text from public.customer_portal_invoice_finance_events")).rows,[{sales_document_id:106,company_id:1,correlation_id:"customer_portal:invoice:106:issued",gross_amount:"100.00"}]);
      assert.equal((await fixture.query("select count(*)::int n from public.payments where ref_id=106 and ref_kind='sales'")).rows[0].n,0);
      await assert.rejects(fixture.query("update public.customer_portal_invoice_finance_events set gross_amount=101"),/CP021_INVOICE_EVENT_IMMUTABLE/);
      console.log("CP021_PORTAL_ISSUE_UNPAID_IMMUTABLE_ROLLBACK_PASS");
      console.log("CP022_PORTAL_CST_DEV_ENUM_AND_PAYMENT_TIMESTAMP_COMPATIBILITY_PASS");
      // Source-side cancellation is owned by the paired Finance Owner PR.
      // Simulate its committed document status here, not an actual refund.
      await fixture.query("insert into public.sales_documents(id,doc_number,kind,status,invoice_status,payment_status,amount_paid,customer_id,customer_name,total_amount,grand_total,company_id) values(105,'CP020-CANCEL','order','cancelled','invoiced','unpaid',0,42,'Fixture owner',100,100,1)");
      const cancelled=await call(handleCustomerInvoices,{request:{method:"GET"},user:customer,invoiceId:105});
      assert.equal(cancelled.status,200);
      assert.equal(cancelled.body.status,"cancelled");
      assert.equal(cancelled.body.grandTotal,100);
      assert.equal(cancelled.body.outstanding,0);
      assert.equal((await reserve("cp020-cancelled-payment","1.00",customer,105)).status,409);
      const list=await call(handleCustomerInvoices,{request:{method:"GET"},user:customer});
      assert.equal(list.body.find(i=>i.id===105).status,"cancelled");
      console.log("CP020_PORTAL_CANCELLED_INVOICE_READ_ONLY_PAYMENT_DENIED_PASS");
    }finally{delete process.env.CUSTOMER_PORTAL_FINANCE_MODE;await fixture.query("drop table if exists public.customer_portal_invoice_finance_events; drop function if exists public.cp021_protect_invoice_event(); drop table public.customer_portal_payment_refunds,public.customer_portal_credit_notes,public.customer_payment_finance_events,public.tax_rules,public.sales_document_lines")}

    console.log("CP-019 exact proof, gateway pending, DP and full payment, duplicate approval, rollback, AR reconciliation PASS");
    }
    console.log("CP-014 password login, rate limit, cookie exchange and verification object boundary PASS");
    console.log("CP-013 HTTP acceptance: CORS, JWT, tenant scope, payment and admin authorization PASS");
  } finally {
    if(runtime && runtime.exitCode===null && runtime.signalCode===null) {
      runtime.kill("SIGTERM");
      await Promise.race([runtimeExited,delay(3000)]);
      if(runtime.exitCode===null && runtime.signalCode===null) {runtime.kill("SIGKILL"); await runtimeExited;}
    }
    if (closeDatabase) await closeDatabase();
    if (created) await fixture.query("drop table public.users,public.paylabs_configurations,public.paylabs_payment_methods,public.mkt_po_payment_proofs,public.mkt_vendor_quote_lines,public.mkt_po_shipments,public.mkt_purchase_order_lines,public.mkt_po_shipment_items,public.mkt_po_shipment_events,public.mkt_po_goods_receipts,public.mkt_po_goods_receipt_items,public.mkt_vendor_quotes,public.suppliers,public.rfq_activity_logs,public.mkt_gateway_payments,public.logistic_order_items,public.logistic_orders,public.mkt_purchase_orders,public.mkt_rfq_approvals,public.mkt_rfq_lines,public.mkt_rfqs,public.customer_verification_documents,public.portal_customer_profiles,public.portal_customer_notifications,public.activity_logs,public.payments,public.sales_documents,public.portal_company_members,public.portal_customers; drop type public.payment_status,public.sales_payment_status,public.payment_ref_kind,public.payment_provider,public.mkt_rfq_status,public.mkt_po_status,public.sales_doc_kind,public.sales_doc_status,public.sales_invoice_status");
    await fixture.end();
  }
});
