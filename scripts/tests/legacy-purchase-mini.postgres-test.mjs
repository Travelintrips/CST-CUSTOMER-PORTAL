import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import {readFileSync} from "node:fs";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {handleLegacyPurchaseMini} from "../../server/legacy-purchase-mini.mjs";

test("CP-049 purchase request and receipt intake, immutable quantity/cost, vendor invoice fail-closed",async()=>{
  assert.equal(process.env.CP006_ISOLATED_DB,"1");
  const pool=new pg.Pool({host:"127.0.0.1",port:55432,database:"cp006_fixture",user:"cp006_fixture",password:"cp006-fixture-password",ssl:false,max:8,connectionTimeoutMillis:5000});
  const a="a".repeat(48),b="b".repeat(48),c="c".repeat(48),d="d".repeat(48),e="e".repeat(48),f="f".repeat(48);
  const body={requesterName:"QA",department:"DEV",requiredDate:"2026-12-31",notes:"QA",items:[{id:"qa-a",name:"QA material",qty:"2",unit:"pcs",estimatedCost:"100",notes:""}]};
  const item={name:"QA item",unit:"pcs",qtyOrdered:0.3,unitCost:1250};
  const receipt={receiverName:"QA",deliveryNote:"QA-DN",notes:"",receiptLines:[{...item,qtyReceived:0.1,qtyRejected:0.2}]};
  const invoke=(key,method="GET",body)=>handleLegacyPurchaseMini({pool,key,method,body});
  let runtime,exited;
  try{
    assert.deepEqual((await pool.query("select current_database() as name,current_user as owner")).rows[0],{name:"cp006_fixture",owner:"cp006_fixture"});
    assert.equal((await pool.query("select to_regclass('public.purchase_mini_forms') as t")).rows[0].t,null);
    await pool.query(`create table public.purchase_mini_forms(id serial primary key,token text not null unique,form_type text not null,ref_number text,title text,notes text,target_name text,currency text not null default 'IDR',payload jsonb not null default '{}',status text not null default 'pending',submission_data jsonb default '{}',submitted_at timestamp,order_id int,purchase_doc_id int,created_at timestamp default now() not null,created_by text,expires_at timestamp);`);
    await pool.query("insert into public.purchase_mini_forms(token,form_type,ref_number,payload,order_id,purchase_doc_id,expires_at) values ($1,'purchase_request','QA-A','{}',1,null,null),($2,'goods_receipt','QA-B',$7,2,100,null),($3,'vendor_invoice','QA-VI','{}',3,101,null),($4,'purchase_request','QA-EXPIRED','{}',4,null,now()-interval '1 day'),($5,'purchase_request','QA-E','{}',5,null,null),($6,'goods_receipt','QA-F',$7,6,102,null)",[a,b,c,d,e,f,JSON.stringify({items:[{...item,privateInternal:"not returned"}],poNumber:"QA-PO",privateInternal:"not returned"})]);
    assert.equal((await invoke(a)).value.formType,"purchase_request");
    assert.equal((await invoke(b)).value.payload.privateInternal,undefined);
    assert.equal((await invoke(b)).value.payload.items[0].privateInternal,undefined);
    assert.equal((await invoke(d)).status,410);
    assert.equal((await invoke("bad")).status,404);
    assert.equal((await invoke(a,"DELETE")).status,405);
    for(const invalid of [{...body,orderId:2},{...body,items:[{...body.items[0],qty:"-1"}]},{...body,items:[{...body.items[0],estimatedCost:"Infinity"}]},{...body,items:[body.items[0],body.items[0]]},{...body,requiredDate:"2026-02-30"}]) assert.equal((await invoke(a,"POST",invalid)).status,400);
    const race=await Promise.all(Array.from({length:8},()=>invoke(a,"POST",body)));
    assert.equal(race.filter(x=>x.status===200).length,1);
    assert.equal(race.filter(x=>x.status===409).length,7);
    assert.equal(race.find(x=>x.status===200).value.processingStatus,"submitted_for_review");
    assert.equal((await invoke(e)).value.status,"pending");
    for(const tamper of [{qtyReceived:0.4},{qtyRejected:-1},{unitCost:1},{qtyOrdered:10},{name:"other"}]) assert.equal((await invoke(b,"POST",{...receipt,receiptLines:[{...receipt.receiptLines[0],...tamper}]})).status,400);
    await pool.query("alter table public.purchase_mini_forms add constraint cp049_force_rollback check (token <> 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' or status <> 'submitted')");
    await assert.rejects(invoke(b,"POST",receipt));
    assert.equal((await invoke(b)).value.status,"pending");
    await pool.query("alter table public.purchase_mini_forms drop constraint cp049_force_rollback");
    assert.equal((await invoke(b,"POST",receipt)).status,200);
    assert.equal((await invoke(c)).status,503);
    assert.equal((await invoke(c,"POST",{vendorInvoiceRef:"QA-INV",invoiceAmount:100,bankAccount:"123"})).status,503);
    assert.deepEqual((await pool.query("select status,submitted_at,submission_data from public.purchase_mini_forms where token=$1",[c])).rows[0],{status:"pending",submitted_at:null,submission_data:{}});
    assert.equal((await pool.query("select to_regclass('public.vendor_invoices') as t")).rows[0].t,null);
    if(!(await pool.query("select to_regnamespace('portal_rate_limit') as ns")).rows[0].ns) await pool.query(readFileSync(new URL("../../supabase/migrations/20261219190000_portal_distributed_rate_limit.sql",import.meta.url),"utf8"));
    const scope=(await pool.query("select pg_get_constraintdef(oid) as def from pg_constraint where conrelid='portal_rate_limit.buckets'::regclass and conname='buckets_scope_check'")).rows[0].def;
    if(!scope.includes("legacy-purchase-mini:ip")) await pool.query(readFileSync(new URL("../../supabase/migrations/20261222220000_legacy_link_rate_limit.sql",import.meta.url),"utf8"));
    const g="1".repeat(48),h="2".repeat(48),bad="3".repeat(48);
    await pool.query(`create table public.vendor_invoices(id int primary key,company_id int,invoice_number text,supplier_name text,supplier_id int,po_id int,currency text,status text,grand_total numeric,total_amount numeric,tax_amount numeric,invoice_date timestamp);
      create table public.purchase_documents(id int primary key,company_id int,supplier_id int,doc_number text,kind text,status text);
      insert into public.vendor_invoices values(201,1,'QA-VI-201','QA Vendor',5,301,'IDR','draft',111,100,11,'2026-12-21');
      insert into public.purchase_documents values(301,1,5,'QA-PO-301','order','confirmed');`);
    await pool.query("insert into public.purchase_mini_forms(token,form_type,ref_number,target_name,purchase_doc_id) values($1,'vendor_invoice','QA-VI-201','QA Vendor',201),($2,'vendor_invoice','QA-VI-201','QA Vendor',201),($3,'vendor_invoice','QA-VI-201','Wrong Vendor',201)",[g,h,bad]);
    const viBody={vendorInvoiceRef:"QA-EXT",invoiceDate:"2026-12-21",invoiceAmount:111,bankName:"QA Bank",bankAccount:"123456",accountHolder:"QA Vendor",notes:""};
    assert.equal((await invoke(bad)).status,503);
    assert.equal((await invoke(g)).value.payload.grandTotal,111);
    assert.equal((await invoke(g,"POST",{...viBody,invoiceAmount:112})).status,400);
    assert.equal((await invoke(g,"POST",{...viBody,invoiceDate:"2026-12-20"})).status,400);
    assert.equal((await invoke(g,"POST",{...viBody,companyId:2})).status,400);
    const viRace=await Promise.all([invoke(g,"POST",viBody),invoke(h,"POST",viBody)]);
    assert.deepEqual(viRace.map(x=>x.status).sort(),[200,409]);
    assert.equal((await pool.query("select status from public.vendor_invoices where id=201")).rows[0].status,"draft");
    assert.equal((await pool.query("select count(*)::int n from public.purchase_mini_forms where purchase_doc_id=201 and status='submitted'")).rows[0].n,1);
    const base="http://127.0.0.1:18457";
    runtime=spawn(process.execPath,["--input-type=module","-e",`
      const db=await import("./server/db.mjs");
      if(db.databaseEnvironment!=="development"||db.pool.totalCount!==0||db.pool.options.connectionString!==process.env.SUPABASE_DATABASE_URL_DEV)throw Error("unsafe fixture");
      db.pool.options.ssl=false;await import("./server/index.mjs");
    `],{cwd:new URL("../../",import.meta.url),env:{PATH:process.env.PATH,HOME:process.env.HOME,APP_ENV:"test",NODE_ENV:"test",PORT:"18457",SESSION_SECRET:"cp049-fixture-only-session-secret-32",SUPABASE_DATABASE_URL_DEV:"postgresql://cp006_fixture:cp006-fixture-password@127.0.0.1:55432/cp006_fixture",PORTAL_RATE_LIMIT_HMAC_KEY:"cp049-mini-fixture-rate-limit-key-32",PORTAL_RELEASE_ID:"cp049-mini-fixture",CUSTOMER_PORTAL_WA_WORKER_ENABLED:"false",PORTAL_DRAIN_DELAY_MS:"0",PORTAL_SHUTDOWN_TIMEOUT_MS:"1000"},stdio:["ignore","ignore","ignore"]});
    exited=once(runtime,"exit");
    let ready=false;
    for(let n=0;n<80;n++){assert.equal(runtime.exitCode,null);try{const r=await fetch(base+"/api/readyz",{signal:AbortSignal.timeout(1000)});if(r.ok&&(await r.json()).releaseId==="cp049-mini-fixture"){ready=true;break;}}catch{}await delay(250);}
    assert.ok(ready);
    const http=(token,body)=>fetch(base+"/api/purchase-mini/"+token,{method:body?"POST":"GET",headers:body?{"Content-Type":"application/json"}:{},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(5000),redirect:"error"});
    assert.equal((await(await http(e)).json()).refNumber,"QA-E");
    assert.equal((await http(e,body)).status,200);
    assert.equal((await http(e,body)).status,409);
    assert.equal((await http(f,receipt)).status,200);
    assert.equal((await http(c,body)).status,503);
    assert.equal((await http(g)).status,200);
    assert.equal((await pool.query("select attempts from portal_rate_limit.buckets where scope='legacy-purchase-mini:ip'")).rows[0].attempts,6);
    assert.equal((await pool.query("select order_id,purchase_doc_id from public.purchase_mini_forms where token=$1",[f])).rows[0].purchase_doc_id,102);
  }finally{
    if(runtime&&runtime.exitCode===null&&runtime.signalCode===null){runtime.kill("SIGTERM");await Promise.race([exited,delay(3000)]);if(runtime.exitCode===null&&runtime.signalCode===null){runtime.kill("SIGKILL");await exited;}}
    await pool.end();
  }
});
