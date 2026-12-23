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
 CREATE TABLE portal_company_members(id serial primary key,portal_customer_id int,company_id int,is_active boolean,buyer_role text,department text,cost_center text,approval_level int,spending_limit numeric,created_at timestamptz default now());
 CREATE TABLE companies(id int primary key,name text,legal_name text,company_name text,code text,company_code text);
 CREATE TABLE portal_company_requests(portal_customer_id int,requested_company_name text,requested_registration_number text,status text,matched_company_id int,created_at timestamptz);
 CREATE TABLE portal_customer_services(customer_id int,service_id int);
 CREATE TABLE portal_customer_profiles(id serial primary key,customer_id int,company_name text,company_address text,ktp_address text,additional_notes jsonb,updated_at timestamptz,profile_status text,verification_status text);
 CREATE TABLE onboarding_approvals(id int,customer_id int,status text,account_type text,created_at timestamptz);
 CREATE TABLE suppliers(id int primary key,name text,status text,registration_status text,is_active boolean,is_verified boolean,marketplace_status text);
 CREATE TABLE vendor_profiles(id int primary key,customer_id int,supplier_id int,company_name text,verification_status text,bank_account_number text,updated_at timestamptz,full_address text,nib text,service_type text,legality_doc_url text);
 CREATE TABLE logistic_orders(id int primary key,portal_customer_id int,company_id int,email text,status text,order_number text,origin text,destination text,shipment_type text,commodity text);
 CREATE TABLE logistic_order_rfqs(id int,rfq_number text,order_id int,status text,created_at timestamptz,vendor_ids int[]);
 CREATE TABLE logistic_order_quotes(id int,rfq_id int,order_id int,vendor_price numeric,selling_price numeric,estimated_pickup timestamptz,estimated_delivery timestamptz,vendor_notes text,quote_status text,reply_source text,created_at timestamptz,vendor_id int);
 CREATE TABLE mkt_rfqs(id int,rfq_number text,status text,buyer_name text,buyer_company text,required_delivery_date date,delivery_address text,notes text,line_count int);
 CREATE TABLE mkt_vendor_quotes(id int,rfq_id int,status text,valid_until timestamptz,submitted_at timestamptz,token text,created_at timestamptz,vendor_id int);
 CREATE TABLE mkt_purchase_orders(id int,po_number text,rfq_id int,quote_id int,status text,total_amount numeric,tax_amount numeric,grand_total numeric,currency_snapshot text,confirmed_at timestamptz,created_at timestamptz,vendor_token text,vendor_token_expires_at timestamptz,vendor_id int);
 CREATE TABLE portal_product_orders(portal_customer_id int,company_id int,email text,status text);
 CREATE TABLE customer_service_requests(portal_customer_id int,customer_id int,company_id int,customer_email text,status text);
 CREATE TABLE trucking_booking_requests(portal_customer_id int,customer_id int,company_id int,status text);
 CREATE TABLE air_freight_orders(portal_customer_id int,customer_id int,company_id int,customer_email text,status text,tracking_status text);
 CREATE TABLE ocean_freight_orders(portal_customer_id int,customer_id int,company_id int,customer_email text,status text,tracking_status text);
 CREATE TABLE company_settings(id int,company_id text,company_name text,company_phone text,company_address text,company_email text,logo_url text,updated_at timestamptz);
 CREATE TABLE portal_content(key text,value text,locale text);
 CREATE TABLE portal_customer_notifications(id int,event_key text,type text,title text,message text,payload jsonb,is_read boolean,created_at timestamptz,portal_customer_id int,read_at timestamptz);
 CREATE TABLE vendor_catalog_items(id int primary key,vendor_id int,name text,created_at timestamptz default now(),media_assets jsonb,is_active boolean,is_published boolean,status text);
 CREATE TABLE vendor_notifications(id int,type text,title text,message text,payload jsonb,is_read boolean,created_at timestamptz,read_at timestamptz,vendor_id int);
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
 INSERT INTO companies VALUES(1,'Fixture Company A',null,null,'QA-A',null),(3,'Fixture Company B',null,null,'QA-B',null);
 INSERT INTO portal_customer_profiles(customer_id,company_name,company_address,ktp_address,profile_status,verification_status,updated_at) SELECT id,name,'Fixture company address','Fixture personal address','active','verified',now() FROM portal_customers;
 INSERT INTO suppliers VALUES(50,'Fixture Supplier','active','approved',true,true,'active');
 INSERT INTO vendor_profiles VALUES(80,3,50,'Fixture Supplier','verified','1234567890',now(),'Fixture supplier address','QA-NIB','logistics','fixture');
 INSERT INTO vendor_catalog_items VALUES(701,50,'QA Catalog A',now(),'[]',true,true,'approved'),(702,99,'QA Catalog B',now(),'[]',true,true,'approved');
 INSERT INTO logistic_orders(id,portal_customer_id,company_id,email,status,order_number) VALUES(501,1,1,'a@example.invalid','completed','L-QA-A');
 INSERT INTO logistic_order_rfqs VALUES(1,'LR-QA-A',501,'closed',now(),ARRAY[50]),(2,'LR-QA-OTHER',501,'open',now(),ARRAY[99]);
 INSERT INTO logistic_order_quotes(id,rfq_id,order_id,quote_status,created_at,vendor_id) VALUES(1,1,501,'approved',now(),50),(2,2,501,'approved',now(),99);
 INSERT INTO mkt_rfqs(id,rfq_number,status) VALUES(71,'MR-QA-A','awarded'),(72,'MR-QA-OTHER','awarded');
 INSERT INTO mkt_vendor_quotes(id,rfq_id,status,vendor_id,created_at) VALUES(81,71,'submitted',50,now()),(82,72,'submitted',99,now());
 INSERT INTO mkt_purchase_orders(id,po_number,rfq_id,quote_id,status,vendor_id,created_at) VALUES(91,'MP-QA-A',71,81,'issued',50,now()),(92,'MP-QA-OTHER',72,82,'completed',99,now());
 INSERT INTO sales_documents(id,doc_number,kind,status,invoice_status,payment_status,amount_paid,customer_id,customer_name,total_amount,grand_total,company_id,invoice_number)
 VALUES(101,'QA-A','order','confirmed','invoiced','partial',30,1,'Fixture A',100,100,1,'INV-QA-A'),
 (102,'QA-B','order','confirmed','invoiced','unpaid',0,2,'Fixture B',200,200,3,'INV-QA-B');
 INSERT INTO sales_document_lines(id,document_id,name,quantity,unit_price,subtotal) VALUES(1,101,'Fixture A line',1,100,100),(2,102,'Fixture B line',1,200,200);
 INSERT INTO payments(id,ref_kind,ref_id,ref_doc_number,amount,status,provider,company_id,provider_merchant_trade_no,payment_method) VALUES(1,'sales',101,'QA-A',30,'paid','paylabs',1,'qa-a','portal_manual');
 INSERT INTO accounting_entries VALUES(900,1,'sales_invoice',101,'posted',100,100),(901,1,'purchase_bill',55,'posted',80,80),(902,3,'sales_invoice',102,'posted',200,200);
 INSERT INTO ar_subledger VALUES(1,101,900,100,30,70),(3,102,902,200,0,200);
 INSERT INTO vendor_invoices VALUES(55,1,'posted',901,80);
 `);
 // Complete the ancillary service-operation read schema in this disposable fixture.
 await db.query(`
 ALTER TABLE mkt_rfqs ADD COLUMN approval_status text, ADD COLUMN buyer_email text, ADD COLUMN buyer_phone text, ADD COLUMN company_id int, ADD COLUMN portal_customer_id int, ADD COLUMN created_at timestamptz, ADD COLUMN updated_at timestamptz;
 ALTER TABLE logistic_orders ADD COLUMN operational_status text, ADD COLUMN admin_approval_status text, ADD COLUMN customer_name text, ADD COLUMN phone text, ADD COLUMN company_name text, ADD COLUMN created_at timestamptz, ADD COLUMN updated_at timestamptz, ADD COLUMN notes text, ADD COLUMN final_selling_price numeric, ADD COLUMN quotation_sent_at timestamptz, ADD COLUMN customer_quote_status text, ADD COLUMN terms_conditions text, ADD COLUMN quote_notes text, ADD COLUMN payment_status text, ADD COLUMN payment_proof_url text, ADD COLUMN grand_total numeric;
 ALTER TABLE portal_product_orders ADD COLUMN id int, ADD COLUMN order_number text, ADD COLUMN customer_name text, ADD COLUMN phone text, ADD COLUMN created_at timestamptz, ADD COLUMN updated_at timestamptz, ADD COLUMN notes text, ADD COLUMN shipping_address text, ADD COLUMN vendor_name_selected text, ADD COLUMN vendor_quoted_price numeric;
 ALTER TABLE customer_service_requests ADD COLUMN id int, ADD COLUMN request_number text, ADD COLUMN customer_name text, ADD COLUMN customer_phone text, ADD COLUMN customer_company text, ADD COLUMN request_type text, ADD COLUMN trade_type text, ADD COLUMN notes text, ADD COLUMN admin_notes text, ADD COLUMN created_at timestamptz, ADD COLUMN updated_at timestamptz;
 CREATE TABLE portal_quick_quotes(id int primary key,quote_number text,status text,name text,email text,phone text,company text,service_category text,origin text,destination text,description text,created_at timestamptz,updated_at timestamptz,admin_notes text);
 ALTER TABLE air_freight_orders ADD COLUMN id int, ADD COLUMN order_number text, ADD COLUMN customer_name text, ADD COLUMN customer_phone text, ADD COLUMN customer_company text, ADD COLUMN origin_airport text, ADD COLUMN destination_airport text, ADD COLUMN estimated_price_idr numeric, ADD COLUMN final_price_idr numeric, ADD COLUMN grand_total numeric, ADD COLUMN pricing_breakdown jsonb, ADD COLUMN notes text, ADD COLUMN created_at timestamptz, ADD COLUMN updated_at timestamptz;
 ALTER TABLE ocean_freight_orders ADD COLUMN id int, ADD COLUMN order_number text, ADD COLUMN customer_name text, ADD COLUMN customer_phone text, ADD COLUMN origin_port text, ADD COLUMN destination_port text, ADD COLUMN estimated_price_idr numeric, ADD COLUMN final_price_idr numeric, ADD COLUMN grand_total numeric, ADD COLUMN pricing_breakdown jsonb, ADD COLUMN customer_notes text, ADD COLUMN created_at timestamptz, ADD COLUMN updated_at timestamptz;
 INSERT INTO portal_quick_quotes(id,quote_number,status,name,phone,created_at) VALUES(601,'CP055-QA-QUOTE','submitted','QA only','08123456789',now());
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
 `],{cwd:process.cwd(),env:{PATH:process.env.PATH,APP_ENV:process.env.CP054_BROWSER_ONLY==="1"?"development":"test",NODE_ENV:"test",PORT:"18456",PORTAL_DEV_BIND_HOST:"127.0.0.1",SESSION_SECRET:secret,SUPABASE_DATABASE_URL_DEV:dsn,PORTAL_RELEASE_ID:"cp054-isolated",...(process.env.CP054_BROWSER_ONLY==="1"?{CUSTOMER_PORTAL_PUBLIC_DIR:"/qa-assets",CUSTOMER_PORTAL_DEV_VPS_SERVE_STATIC:"1"}:{}),PORTAL_RATE_LIMIT_HMAC_KEY:"cp054-synthetic-rate-limit-secret-fixture-only",CUSTOMER_PORTAL_WA_WORKER_ENABLED:"false",CUSTOMER_PORTAL_DEV_VENDOR_WA_ENABLED:"false",PORTAL_DRAIN_DELAY_MS:"0",PORTAL_SHUTDOWN_TIMEOUT_MS:"1000"},stdio:["ignore","inherit","inherit"]});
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
 if(process.env.CP056_ADJUSTMENT_ONLY==="1"){
   const customerPaths=["/api/portal/me/invoices","/api/portal/me/invoices/101","/api/portal/me/payments"];
   const financePaths=["/api/portal/admin/invoices","/api/portal/admin/invoices/101","/api/portal/admin/payments"];
   const expect=async(path,cookie,status)=>{const r=await call(path,{cookie});assert.equal(r.status,status,path+" "+JSON.stringify(r.body));return r.body};
   await db.query(`CREATE TABLE customer_portal_payment_refunds(payment_id int,company_id int,sales_document_id int,amount numeric,journal_entry_id int);
     CREATE TABLE customer_portal_credit_notes(sales_document_id int,company_id int,amount numeric,journal_entry_id int);
     INSERT INTO customer_portal_payment_refunds VALUES(1,1,101,10,903);
     INSERT INTO customer_portal_credit_notes VALUES(101,1,15,904);
     INSERT INTO accounting_entries VALUES(903,1,'customer_payment_refund',1,'posted',10,10),(904,1,'customer_credit_note',101,'posted',15,15);
     UPDATE sales_documents SET amount_paid=20 WHERE id=101;
     UPDATE ar_subledger SET paid_amount=20,outstanding_amount=65 WHERE invoice_id=101;`);
   const adjustmentSnapshot=async()=>({finance:await snapshot(),adjustments:(await db.query(`select jsonb_build_object(
     'refunds',(select jsonb_agg(to_jsonb(r) order by journal_entry_id) from customer_portal_payment_refunds r),
     'credits',(select jsonb_agg(to_jsonb(c) order by journal_entry_id) from customer_portal_credit_notes c)) data`)).rows[0].data});
   const clean=await adjustmentSnapshot();
   if(process.env.CP054_BROWSER_ONLY==="1"){
     const {verifyAdjustmentBrowser}=await import("./cp056-adjustment-browser.mjs");
     await verifyAdjustmentBrowser({base,customer,finance:owner,db});
     assert.deepEqual(await adjustmentSnapshot(),clean);
   } else {
   for(const [paths,cookie] of [[customerPaths,customer],[financePaths,finance],[financePaths,owner]]){
     const detail=await expect(paths[1],cookie,200);
     assert.deepEqual([detail.creditNoteAmount,detail.amountPaid,detail.outstanding,detail.payments[0].refundedAmount],[15,20,65,10]);
     assert.equal(detail.payments[0].refundStatus,"partially_refunded");
     await expect(paths[0],cookie,200); await expect(paths[2],cookie,200);
   }
   // Deterministic MVCC race: the API reads credit notes before waiting on the
   // refund table lock. A single synthetic writer commits a new credit/refund
   // and payment together, keeping the invoice's recorded net paid unchanged.
   // Existing read-committed code returns a mixed credit/refund detail here.
   const concurrentProjection=async(path,cookie,isList)=>{
     const invoice=body=>isList?(Array.isArray(body)?body:body.items).find(x=>x.id===101):body;
     const assertProjection=(body,credit,refund,outstanding)=>{
       const row=invoice(body);
       assert.ok(row,"fixture invoice missing");
       assert.deepEqual([row.creditNoteAmount,row.amountPaid,row.outstanding],[credit,20,outstanding]);
       if(!isList)assert.equal(row.payments.find(p=>p.id===1).refundedAmount,refund);
     };
     await db.query("BEGIN");
     let waiting;
     try{
       await db.query("LOCK TABLE public.customer_portal_payment_refunds IN ACCESS EXCLUSIVE MODE");
       await db.query(`UPDATE customer_portal_payment_refunds SET amount=20 WHERE payment_id=1;
         UPDATE customer_portal_credit_notes SET amount=25 WHERE sales_document_id=101;
         INSERT INTO payments(id,ref_kind,ref_id,ref_doc_number,amount,status,provider,company_id,provider_merchant_trade_no,payment_method)
           VALUES(2,'sales',101,'QA-A',10,'paid','paylabs',1,'qa-race','portal_manual');
         UPDATE accounting_entries SET total_debit=20,total_credit=20 WHERE id=903;
         UPDATE accounting_entries SET total_debit=25,total_credit=25 WHERE id=904;
         UPDATE ar_subledger SET outstanding_amount=55 WHERE invoice_id=101;`);
       waiting=call(path,{cookie});
       // Attach a rejection handler immediately while observing the database.
       waiting.catch(()=>{});
       let blocked=false;
       for(let i=0;i<200;i++){
         await db.query("SELECT pg_stat_clear_snapshot()");
         const q=await db.query(`select exists(select 1 from pg_stat_activity
           where pid<>pg_backend_pid() and wait_event_type='Lock'
           and query like '%from public.customer_portal_payment_refunds x left join%') as waiting`);
         if(q.rows[0].waiting){blocked=true;break}
         await delay(50);
       }
       assert.ok(blocked,"API did not reach controlled refund read barrier: "+path);
       await db.query("COMMIT");
       const afterWrite=await adjustmentSnapshot();
       const actual=await waiting;
       assert.equal(actual.status,200,path+" "+JSON.stringify(actual.body));
       assertProjection(actual.body,15,10,65);
       assertProjection(await expect(path,cookie,200),25,20,55);
       assert.deepEqual(await adjustmentSnapshot(),afterWrite,"concurrent reads must not mutate fixture rows");
       console.log("CP056_CONCURRENT_SNAPSHOT_PASS",path,isList?"list":"detail");
     } finally {
       await db.query("ROLLBACK").catch(()=>{});
       if(waiting)await waiting.catch(()=>{});
       await db.query(`BEGIN;
         UPDATE customer_portal_payment_refunds SET amount=10 WHERE payment_id=1;
         UPDATE customer_portal_credit_notes SET amount=15 WHERE sales_document_id=101;
         DELETE FROM payments WHERE id=2;
         UPDATE accounting_entries SET total_debit=10,total_credit=10 WHERE id=903;
         UPDATE accounting_entries SET total_debit=15,total_credit=15 WHERE id=904;
         UPDATE ar_subledger SET outstanding_amount=65 WHERE invoice_id=101;
         COMMIT;`);
       assert.deepEqual(await adjustmentSnapshot(),clean);
     }
   };
   for(const [paths,cookie] of [[customerPaths,customer],[financePaths,finance],[financePaths,owner]]){
     await concurrentProjection(paths[0],cookie,true);
     await concurrentProjection(paths[1],cookie,false);
   }
   // An adjustment that also changes amount_paid takes the invoice row lock.
   // Finance FOR SHARE can raise 40001 under REPEATABLE READ; retry the entire
   // read (including authorization), rather than return 500 or mixed data.
   for(const cookie of [finance,owner]){
     const path=financePaths[1];
     let waiting;
     await db.query("BEGIN");
     try{
       await db.query(`UPDATE sales_documents SET amount_paid=15 WHERE id=101;
         UPDATE customer_portal_payment_refunds SET amount=15 WHERE payment_id=1;
         UPDATE customer_portal_credit_notes SET amount=25 WHERE sales_document_id=101;
         UPDATE accounting_entries SET total_debit=15,total_credit=15 WHERE id=903;
         UPDATE accounting_entries SET total_debit=25,total_credit=25 WHERE id=904;
         UPDATE ar_subledger SET paid_amount=15,outstanding_amount=60 WHERE invoice_id=101;`);
       waiting=call(path,{cookie});waiting.catch(()=>{});
       let blocked=false;
       for(let i=0;i<200;i++){
         await db.query("SELECT pg_stat_clear_snapshot()");
         const q=await db.query(`select exists(select 1 from pg_stat_activity
           where pid<>pg_backend_pid() and wait_event_type='Lock'
           and query like '%from public.sales_documents%'
           and query like '%for share%') as waiting`);
         if(q.rows[0].waiting){blocked=true;break}
         await delay(50);
       }
       assert.ok(blocked,"Finance did not reach invoice row lock barrier");
       await db.query("COMMIT");
       const afterWrite=await adjustmentSnapshot();
       const response=await waiting;
       assert.equal(response.status,200,JSON.stringify(response.body));
       assert.deepEqual([response.body.creditNoteAmount,response.body.amountPaid,
         response.body.outstanding,response.body.payments.find(p=>p.id===1).refundedAmount],[25,15,60,15]);
       assert.deepEqual(await adjustmentSnapshot(),afterWrite);
       console.log("CP056_CONCURRENT_ROW_LOCK_RETRY_PASS",cookie===finance?"Finance":"Owner");
     } finally {
       await db.query("ROLLBACK").catch(()=>{});
       if(waiting)await waiting.catch(()=>{});
       await db.query(`BEGIN;
         UPDATE sales_documents SET amount_paid=20 WHERE id=101;
         UPDATE customer_portal_payment_refunds SET amount=10 WHERE payment_id=1;
         UPDATE customer_portal_credit_notes SET amount=15 WHERE sales_document_id=101;
         UPDATE accounting_entries SET total_debit=10,total_credit=10 WHERE id=903;
         UPDATE accounting_entries SET total_debit=15,total_credit=15 WHERE id=904;
         UPDATE ar_subledger SET paid_amount=20,outstanding_amount=65 WHERE invoice_id=101;
         COMMIT;`);
       assert.deepEqual(await adjustmentSnapshot(),clean);
     }
   }
   const rejected=async(paths,sql,restore,otherStatus=200)=>{
     await db.query(sql);
     const malformed=await adjustmentSnapshot();
     for(const [all,cookie] of [[customerPaths,customer],[financePaths,finance],[financePaths,owner]])
       for(const i of paths)await expect(all[i],cookie,409);
     // Unaffected company still sees its own invoice.
     await expect("/api/portal/me/invoices/102",other,otherStatus);
     assert.deepEqual(await adjustmentSnapshot(),malformed,"read requests must not repair/mutate financial rows");
     await db.query(restore);
     assert.deepEqual(await adjustmentSnapshot(),clean);
   };
   await rejected([0,1,2],"UPDATE customer_portal_payment_refunds SET company_id=3","UPDATE customer_portal_payment_refunds SET company_id=1");
   await rejected([0,1,2],"UPDATE customer_portal_payment_refunds SET amount=31","UPDATE customer_portal_payment_refunds SET amount=10");
   await rejected([0,1,2],"INSERT INTO customer_portal_payment_refunds VALUES(1,1,101,-10,905)","DELETE FROM customer_portal_payment_refunds WHERE journal_entry_id=905");
   await rejected([0,1,2],"UPDATE customer_portal_payment_refunds SET journal_entry_id=NULL","UPDATE customer_portal_payment_refunds SET journal_entry_id=903");
   await rejected([0,1,2],"UPDATE customer_portal_payment_refunds SET sales_document_id=102","UPDATE customer_portal_payment_refunds SET sales_document_id=101",409);
   await rejected([0,1,2],"UPDATE customer_portal_payment_refunds SET amount=10.001","UPDATE customer_portal_payment_refunds SET amount=10");
   await rejected([0,1,2],"UPDATE payments SET status='pending' WHERE id=1","UPDATE payments SET status='paid' WHERE id=1");
   await rejected([0,1],"INSERT INTO customer_portal_payment_refunds VALUES(999,1,101,5,905)","DELETE FROM customer_portal_payment_refunds WHERE journal_entry_id=905");
   await rejected([0,1],"UPDATE customer_portal_credit_notes SET journal_entry_id=NULL","UPDATE customer_portal_credit_notes SET journal_entry_id=904");
   await rejected([0,1],"INSERT INTO customer_portal_credit_notes VALUES(101,1,-15,905)","DELETE FROM customer_portal_credit_notes WHERE journal_entry_id=905");
   await rejected([0,1],"UPDATE sales_documents SET amount_paid=30 WHERE id=101","UPDATE sales_documents SET amount_paid=20 WHERE id=101");
   for(const [paths,cookie] of [[customerPaths,customer],[financePaths,finance],[financePaths,owner]])for(const path of paths)await expect(path,cookie,200);
   assert.deepEqual(await adjustmentSnapshot(),clean);
   console.log("CP056_ADJUSTMENT_READ_INVALID_EVIDENCE_RECOVERY_PASS");
   }
 } else if(process.env.CP055_SERVICE_ONLY==="1"){
   const root="/api/portal/admin/service-operations";
   const get=async(path,cookie=finance)=>call(root+path,{cookie});
   const initial=await get(""); assert.equal(initial.status,200); assert.ok(initial.body.total>=1);
   assert.equal((await get("?service=quote-request")).body.total,1);
   const empty=await get("?service=quote-request&search=nonexistent-qa");assert.equal(empty.status,200);assert.equal(empty.body.total,0);
   assert.equal((await get("/quote-request/601")).status,200);
   assert.equal((await get("",customer)).status,403); assert.equal((await get("",vendor)).status,403);
   await db.query("ALTER TABLE public.mkt_rfqs RENAME TO cp055_unavailable_rfqs");
   for(const path of ["","?service=marketplace","/marketplace/71"]){
     const unavailable=await get(path);assert.equal(unavailable.status,503,path);assert.equal(unavailable.body.total,undefined);assert.equal(unavailable.body.data,undefined);
   }
   const action=await call(root+"/marketplace/71/actions",{cookie:finance,method:"POST",body:{action:"approve"}});
   assert.equal(action.status,503); // No write may occur against unavailable canonical source.
   const healthy=await get("?service=quote-request");assert.equal(healthy.status,200);assert.equal(healthy.body.total,1);
   assert.equal((await get("/quote-request/601")).status,200);
   await db.query("ALTER TABLE public.cp055_unavailable_rfqs RENAME TO mkt_rfqs");
   const recovered=await get("");assert.equal(recovered.status,200);assert.deepEqual(recovered.body,initial.body);
   assert.deepEqual(await snapshot(),before);
   console.log("CP055_SERVICE_AVAILABILITY_PASS healthy, true-empty, denied-roles, aggregate-failure, filtered-failure, detail-failure, action-failure, healthy-source, recovery, finance-snapshot");
 } else if(process.env.CP054_BROWSER_ONLY==="1"){
   const {verifyBrowserRoles}=await import("./cp054-finance-role-browser.mjs");
   await verifyBrowserRoles({base,customer,vendor,finance,roleFilter:process.env.CP054_BROWSER_ROLE_FILTER});
   assert.deepEqual(await snapshot(),before);
 } else {
 const invoices="/api/portal/me/invoices",admin="/api/portal/admin/invoices";
 const expect=async(path,cookie,status)=>{const r=await call(path,{cookie});assert.equal(r.status,status,path);return r.body};
 const a=await expect(invoices,customer,200), b=await expect(invoices,other,200);
 assert.deepEqual(a.map(x=>x.id),[101]);assert.deepEqual(b.map(x=>x.id),[102]);
 assert.equal(a[0].outstanding,70);
 assert.equal((await expect("/api/portal/vendor/vendor-profile",vendor,200)).vendorProfile.supplierId,50);
 assert.equal((await expect("/api/portal/vendor/vendor-profile",vendor,200)).vendorProfile.bankAccountNumberMasked,"••••7890");
 const vendorStats=await expect("/api/portal/me/dashboard-stats",vendor,200);
 console.log("CP054_VENDOR_STATS_OBSERVED",JSON.stringify(vendorStats));
 assert.deepEqual(vendorStats,{rfqReceived:2,rfqSubmitted:2,fulfillmentPending:1,completedOrders:1});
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
 }
} finally {
 if(child&&child.exitCode===null){child.kill("SIGTERM");await Promise.race([once(child,"exit"),delay(3000)]);if(child.exitCode===null)child.kill("SIGKILL")}
 await db.end();
}
