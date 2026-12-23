import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import pg from "pg";
import bcrypt from "bcryptjs";

// This test is executed only in the network-isolated CP054 PostgreSQL namespace.
// No database URL or provider credential is inherited from the invoking shell.
const dsn="postgresql://cp054_fixture:cp054-fixture-only@127.0.0.1:5432/cp054_fixture";
assert.equal(process.env.CP054_ISOLATED,"1");
assert.equal(process.env.SUPABASE_DATABASE_URL_DEV,dsn);
assert.equal(process.env.APP_ENV,"test");
assert.equal(process.env.NODE_ENV,"test");
const db=new pg.Client({connectionString:dsn,ssl:false});
const base="http://127.0.0.1:18456";
const secret="cp054-fixture-session-secret-never-use-outside-test";
let child;
await db.connect();
try {
 assert.deepEqual((await db.query("select current_database() as db,current_user as owner")).rows[0],{db:"cp054_fixture",owner:"cp054_fixture"});
 assert.equal((await db.query("select count(*)::int n from pg_tables where schemaname='public'")).rows[0].n,0);
 await db.query(`
 CREATE SCHEMA portal_rate_limit; CREATE TABLE portal_rate_limit.buckets(scope text,slot int,attempts int,reset_at timestamptz,primary key(scope,slot));
 CREATE TABLE portal_customers(id serial primary key,role text,account_status text default 'active',name text,email text unique,phone text,company text,customer_type text,auth_version int default 0,avatar_url text,created_at timestamptz default now(),password_hash text);
 CREATE TABLE users(id int primary key,email text,role text,system_role text,company_id int,status text,is_active boolean);
 CREATE TABLE portal_company_members(id serial primary key,portal_customer_id int,company_id int,is_active boolean);
 CREATE TABLE portal_customer_services(customer_id int,service_id int);
 CREATE TABLE portal_customer_profiles(id serial primary key,customer_id int,company_name text,company_address text,ktp_address text,additional_notes jsonb,updated_at timestamptz);
 CREATE TABLE suppliers(id int primary key,name text,status text,registration_status text,is_active boolean,is_verified boolean,marketplace_status text);
 CREATE TABLE vendor_profiles(id int primary key,customer_id int,supplier_id int,company_name text,verification_status text,bank_account_number text,updated_at timestamptz);
 CREATE TABLE sales_documents(id int primary key,doc_number text,kind text,status text,invoice_status text,payment_status text,amount_paid numeric,customer_id int,customer_name text,total_amount numeric,grand_total numeric,company_id int,due_date date,invoice_number text,invoice_date date,created_at timestamptz default now(),updated_at timestamptz default now(),notes text,proof_url text,payment_proof_token text,proof_uploaded_at timestamptz,proof_remarks text);
 CREATE TABLE sales_document_lines(id int primary key,document_id int,product_id int,name text,description text,quantity numeric,unit_price numeric,subtotal numeric,sales_uom_id int,base_qty numeric,meta jsonb,product_scope text,service_scope text);
 CREATE TABLE payments(id int primary key,ref_kind text,ref_id int,ref_doc_number text,amount numeric,status text,provider text,company_id int,provider_order_id text,provider_merchant_trade_no text,payment_method text,payment_url text,raw jsonb,expired_at timestamptz,paid_at timestamptz,created_at timestamptz default now(),updated_at timestamptz default now());
 CREATE TABLE accounting_entries(id int primary key,company_id int,source text,source_id int,status text,total_debit numeric,total_credit numeric);
 CREATE TABLE ar_subledger(company_id int,invoice_id int,gl_entry_id int,gross_amount numeric,paid_amount numeric,outstanding_amount numeric);
 CREATE TABLE vendor_invoices(id int primary key,company_id int,status text,journal_entry_id int,grand_total numeric);
 INSERT INTO portal_customers(id,role,name,email,customer_type) VALUES
 (1,'customer','Fixture Customer A','a@example.invalid','company'),(2,'customer','Fixture Customer B','b@example.invalid','company'),
 (3,'vendor','Fixture Vendor','v@example.invalid',null),(4,'admin','Fixture Finance A','dev-admin@dev.local',null),
 (5,'admin','Fixture Unassigned','unassigned@example.invalid',null),(6,'admin','Fixture Owner','owner@example.invalid',null);
 INSERT INTO users VALUES(40,'dev-admin@dev.local','admin','admin',1,'active',true),
 (60,'owner@example.invalid','super_admin','super_admin',null,'active',true);
 INSERT INTO portal_company_members(portal_customer_id,company_id,is_active) VALUES(1,1,true),(2,3,true),(3,1,true),(4,1,true);
 INSERT INTO suppliers VALUES(50,'Fixture Supplier','active','approved',true,true,'active');
 INSERT INTO vendor_profiles VALUES(80,3,50,'Fixture Supplier','verified','1234567890',now());
 INSERT INTO sales_documents(id,doc_number,kind,status,invoice_status,payment_status,amount_paid,customer_id,customer_name,total_amount,grand_total,company_id,invoice_number)
 VALUES(101,'QA-A','order','confirmed','invoiced','partial',30,1,'Fixture A',100,100,1,'INV-QA-A'),
 (102,'QA-B','order','confirmed','invoiced','unpaid',0,2,'Fixture B',200,200,3,'INV-QA-B');
 INSERT INTO sales_document_lines(id,document_id,name,quantity,unit_price,subtotal) VALUES(1,101,'Fixture A line',1,100,100),(2,102,'Fixture B line',1,200,200);
 INSERT INTO payments(id,ref_kind,ref_id,ref_doc_number,amount,status,provider,company_id,provider_merchant_trade_no,payment_method) VALUES(1,'sales',101,'QA-A',30,'paid','paylabs',1,'qa-a','portal_manual');
 INSERT INTO accounting_entries VALUES(900,1,'sales_invoice',101,'posted',100,100),(901,1,'purchase_bill',55,'posted',80,80),(902,3,'sales_invoice',102,'posted',200,200);
 INSERT INTO ar_subledger VALUES(1,101,900,100,30,70),(3,102,902,200,0,200);
 INSERT INTO vendor_invoices VALUES(55,1,'posted',901,80);
 `);
 const snapshot=async()=> (await db.query(`select jsonb_build_object(
 'sales',(select jsonb_agg(to_jsonb(s) order by id) from sales_documents s),
 'payments',(select jsonb_agg(to_jsonb(p) order by id) from payments p),
 'gl',(select jsonb_agg(to_jsonb(e) order by id) from accounting_entries e),
 'ar',(select jsonb_agg(to_jsonb(a) order by invoice_id) from ar_subledger a),
 'ap',(select jsonb_agg(to_jsonb(v) order by id) from vendor_invoices v)) data`)).rows[0].data;
 const before=await snapshot();
 const password="cp054-fixture-password";
 await db.query("update portal_customers set password_hash=$1",[await bcrypt.hash(password,4)]);
 // Explicit environment, and TLS disabled only on the verified disposable namespace.
 child=spawn(process.execPath,["--input-type=module","-e",`
 const db=await import("./server/db.mjs");
 if(db.databaseEnvironment!=="development"||db.pool.options.connectionString!==process.env.SUPABASE_DATABASE_URL_DEV||db.pool.totalCount!==0)throw Error("unsafe fixture DB");
 db.pool.options.ssl=false;
 await import("./server/index.mjs");
 `],{cwd:process.cwd(),env:{PATH:process.env.PATH,APP_ENV:"test",NODE_ENV:"test",PORT:"18456",PORTAL_DEV_BIND_HOST:"127.0.0.1",SESSION_SECRET:secret,SUPABASE_DATABASE_URL_DEV:dsn,PORTAL_RELEASE_ID:"cp054-isolated",PORTAL_RATE_LIMIT_HMAC_KEY:"cp054-synthetic-rate-limit-secret-fixture-only",CUSTOMER_PORTAL_WA_WORKER_ENABLED:"false",CUSTOMER_PORTAL_DEV_VENDOR_WA_ENABLED:"false",PORTAL_DRAIN_DELAY_MS:"0",PORTAL_SHUTDOWN_TIMEOUT_MS:"1000"},stdio:["ignore","inherit","inherit"]});
 let ready=false;
 for(let i=0;i<60;i++){if(child.exitCode!==null)throw Error("runtime exited");try{const r=await fetch(base+"/api/readyz");const b=await r.json();if(r.ok&&b.releaseId==="cp054-isolated"){ready=true;break}}catch{}await delay(250)}
 assert.ok(ready,"isolated runtime readiness");
 const call=async(path,{cookie,method="GET",body}={})=>{
  const r=await fetch(base+path,{method,headers:{...(cookie?{Cookie:cookie}:{}),...(body?{"Content-Type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{}),redirect:"error"});
  return {status:r.status,body:await r.json(),cookie:r.headers.getSetCookie().find(c=>c.startsWith("portal_session="))?.split(";")[0]};
 };
 const login=async(email)=>{
  const r=await call("/api/portal/auth/login",{method:"POST",body:{email,password}});
  assert.equal(r.status,200,"password auth "+email);assert.ok(r.cookie);return r.cookie;
 };
 const customer=await login("a@example.invalid"), other=await login("b@example.invalid"), vendor=await login("v@example.invalid"), finance=await login("dev-admin@dev.local"), unassigned=await login("unassigned@example.invalid"), owner=await login("owner@example.invalid");
 const invoices="/api/portal/me/invoices",admin="/api/portal/admin/invoices";
 const expect=async(path,cookie,status)=>{const r=await call(path,{cookie});assert.equal(r.status,status,path);return r.body};
 const a=await expect(invoices,customer,200), b=await expect(invoices,other,200);
 assert.deepEqual(a.map(x=>x.id),[101]);assert.deepEqual(b.map(x=>x.id),[102]);
 assert.equal(a[0].outstanding,70);
 assert.equal((await expect("/api/portal/vendor/vendor-profile",vendor,200)).vendorProfile.supplierId,50);
 assert.equal((await expect("/api/portal/vendor/vendor-profile",vendor,200)).vendorProfile.bankAccountNumberMasked,"••••7890");
 console.log("CP054_SCOPE_OBSERVED",JSON.stringify({vendorInvoiceStatus:(await call(invoices,{cookie:vendor})).status,adminInvoiceIds:(await call(admin,{cookie:finance})).body.items?.map(x=>x.id)}));
 await expect(invoices,vendor,403);await expect(invoices+"/101",vendor,403);await expect("/api/portal/me/payments",vendor,403);
 assert.equal((await call(invoices+"/101/payments",{cookie:vendor,method:"POST",body:{amount:10,idempotencyKey:"cp054-denied-vendor"}})).status,403);
 await expect(admin,customer,403);await expect(admin,vendor,403);
 const list=await expect(admin,finance,200);assert.deepEqual(list.items.map(x=>x.id),[101]);
 const own=await expect(admin+"/101",finance,200);assert.equal(own.lines[0].name,"Fixture A line");assert.equal(own.payments[0].amount,30);
 await expect(admin+"/102",finance,404);
 await expect(admin,unassigned,403);await expect(admin+"/101",unassigned,403);
 assert.deepEqual((await expect(admin,owner,200)).items.map(x=>x.id).sort((a,b)=>a-b),[101,102]);
 assert.deepEqual((await expect("/api/portal/admin/payments",finance,200)).items.map(x=>x.id),[1]);
 // Cross-boundary readback: Customer UI balance, Finance UI balance, and
 // synthetic persisted AR/GL/AP evidence agree; do not confuse fixture journals
 // with a fresh posting-engine execution (prior posting tests retained).
 const ar=(await db.query("select gross_amount,paid_amount,outstanding_amount from ar_subledger where invoice_id=101 and company_id=1")).rows[0];
 assert.deepEqual([own.amount,own.amountPaid,own.outstanding],[+ar.gross_amount,+ar.paid_amount,+ar.outstanding_amount]);
 assert.equal((await db.query("select count(*)::int n from accounting_entries where total_debit<>total_credit")).rows[0].n,0);
 assert.equal((await db.query("select count(*)::int n from vendor_invoices v join accounting_entries e on e.id=v.journal_entry_id and e.company_id=v.company_id and e.source='purchase_bill' and e.total_credit=v.grand_total")).rows[0].n,1);
 assert.equal((await db.query("select count(*)::int n from accounting_entries")).rows[0].n,3);
 await db.query("update portal_company_members set is_active=false where portal_customer_id=4");
 await expect(admin,finance,403);await expect(admin+"/101",finance,403);
 assert.deepEqual(await snapshot(),before,"no financial row changed through readback or rejected request");
 console.log("CP054_HTTP_CUSTOMER_VENDOR_FINANCE_SCOPE_AND_AR_AP_GL_READBACK_PASS");
} finally {
 if(child&&child.exitCode===null){child.kill("SIGTERM");await Promise.race([once(child,"exit"),delay(3000)]);if(child.exitCode===null)child.kill("SIGKILL")}
 await db.end();
}
