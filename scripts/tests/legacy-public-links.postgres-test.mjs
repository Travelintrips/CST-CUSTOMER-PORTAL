import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { handleLegacyPublicLink, matchLegacyPublicLink, safeShortTarget } from "../../server/legacy-public-links.mjs";
import { createDistributedRateLimiter } from "../../server/distributed-rate-limit.mjs";

test("CP-049 legacy link capabilities, atomic writes, expiry and redirect fence (disposable PostgreSQL)", async () => {
  assert.equal(process.env.CP006_ISOLATED_DB, "1");
  const pool = new pg.Pool({host:"127.0.0.1",port:55432,database:"cp006_fixture",user:"cp006_fixture",password:"cp006-fixture-password",ssl:false,max:8,connectionTimeoutMillis:5000});
  const origin = "https://portal.example.invalid";
  const invoke = (family,key,method="GET",body) => handleLegacyPublicLink({pool,family,key,method,body,configuredOrigin:origin});
  const a = "a".repeat(64), b="b".repeat(64), c="c".repeat(64), d="d".repeat(64);
  let runtime, exited;
  try {
    assert.deepEqual((await pool.query("select current_database() as name,current_user as owner")).rows[0],{name:"cp006_fixture",owner:"cp006_fixture"});
    for (const name of ["customer_feedback_links","short_links"]) assert.equal((await pool.query("select to_regclass($1) as t",["public."+name])).rows[0].t,null);
    await pool.query(`create table public.customer_feedback_links(id serial primary key, token text not null unique,order_id int,order_number text,customer_name text,service_type text,completed_at timestamp,status text not null default 'pending',rating int,feedback text,submitted_at timestamp,created_at timestamp default now() not null,created_by text,expires_at timestamp);
      create table public.short_links(id serial primary key,code text not null unique,target_url text not null,context text not null default 'general',ref_type text,ref_id text,hit_count int not null default 0,expires_at timestamp,created_at timestamp default now() not null);`);
    await pool.query("insert into public.customer_feedback_links(token,order_number,customer_name,status,expires_at) values ($1,'QA-A','QA Customer A','pending',now()+interval '1 day'),($2,'QA-B','QA Customer B','pending',now()+interval '1 day'),($3,'QA-EXPIRED','QA','pending',now()-interval '1 day'),($4,'QA-REVOKED','QA','revoked',null)",[a,b,c,d]);
    assert.deepEqual(matchLegacyPublicLink("/api/customer-feedback/"+a),{family:"customer-feedback",key:a});
    assert.equal(matchLegacyPublicLink("/api/customer-feedback/"+a+"/extra"),null);
    const get = await invoke("customer-feedback",a);
    assert.equal(get.value.orderNumber,"QA-A");
    assert.equal(get.value.orderId,undefined);
    assert.equal((await invoke("customer-feedback","unknown")).status,404);
    assert.equal((await invoke("customer-feedback",c)).status,410);
    assert.equal((await invoke("customer-feedback",d)).status,409);
    assert.equal((await invoke("customer-feedback",a,"DELETE")).status,405);
    for (const body of [{rating:1.5},{rating:"5"},{rating:6},{rating:5,orderId:2},{rating:5,feedback:"x".repeat(4001)}]) assert.equal((await invoke("customer-feedback",a,"POST",body)).status,400);
    const concurrent = await Promise.all(Array.from({length:8},(_,i)=>invoke("customer-feedback",a,"POST",{rating:5,feedback:"QA "+i})));
    assert.equal(concurrent.filter(x=>x.status===200).length,1);
    assert.equal(concurrent.filter(x=>x.status===409).length,7);
    assert.equal((await invoke("customer-feedback",a)).value.status,"submitted");
    assert.equal((await invoke("customer-feedback",b)).value.status,"pending");
    await pool.query("alter table public.customer_feedback_links add constraint force_fixture_failure check (rating is distinct from 4)");
    await assert.rejects(invoke("customer-feedback",b,"POST",{rating:4}));
    assert.equal((await invoke("customer-feedback",b)).value.status,"pending");
    assert.equal((await invoke("customer-feedback",b,"POST",{rating:3})).status,200);
    await pool.query("insert into public.short_links(code,target_url,expires_at) values ('VALID001',$1,null),('BADURL01','//evil.invalid/x',null),('EXPIRED1',$1,now()-interval '1 day'),('ABSOLUTE',$2,null)",["/customer-feedback/"+a,origin+"/customer-feedback/"+a]);
    for (const invalid of ["//evil.invalid/x","/api/foo","/customer-feedback/%2F","/customer-feedback/../x","/customer-feedback/a?next=x","https://evil.invalid/customer-feedback/a","javascript:alert(1)","/customer-feedback/a\\\\x"]) assert.equal(safeShortTarget(invalid,origin),null,invalid);
    assert.equal((await invoke("q","BADURL01")).status,404);
    assert.equal((await invoke("q","EXPIRED1")).status,410);
    assert.equal((await invoke("q","MISSING1")).status,404);
    assert.equal((await invoke("q","VALID001","POST")).status,405);
    const hits=await Promise.all(Array.from({length:8},()=>invoke("q","VALID001")));
    assert.ok(hits.every(x=>x.status===200&&x.value.targetUrl==="/customer-feedback/"+a));
    assert.equal((await invoke("q","ABSOLUTE")).value.targetUrl,"/customer-feedback/"+a);
    assert.deepEqual((await pool.query("select code,hit_count from public.short_links order by code")).rows,[{code:"ABSOLUTE",hit_count:1},{code:"BADURL01",hit_count:0},{code:"EXPIRED1",hit_count:0},{code:"VALID001",hit_count:8}]);
    if (!(await pool.query("select to_regnamespace('portal_rate_limit') as ns")).rows[0].ns) await pool.query(readFileSync(new URL("../../supabase/migrations/20261219190000_portal_distributed_rate_limit.sql",import.meta.url),"utf8"));
    await pool.query(readFileSync(new URL("../../supabase/migrations/20261222220000_legacy_link_rate_limit.sql",import.meta.url),"utf8"));
    const limiter=createDistributedRateLimiter({query:pool.query.bind(pool),secret:"synthetic-cp049-link-rate-limit-key-32"});
    for (const family of ["q","customer-feedback"]) {
      const claims=await Promise.all(Array.from({length:61},()=>limiter("legacy-"+family+":ip:127.0.0.1",60,900000)));
      assert.equal(claims.filter(Boolean).length,60);
    }
    assert.equal((await pool.query("select relrowsecurity from pg_class where oid='portal_rate_limit.buckets'::regclass")).rows[0].relrowsecurity,true);
    // Full standalone HTTP dispatch, not a mocked frontend response.
    const base = "http://127.0.0.1:18456";
    runtime = spawn(process.execPath, ["--input-type=module","-e",`
      const db = await import("./server/db.mjs");
      if(db.databaseEnvironment !== "development" || db.pool.totalCount !== 0 || db.pool.options.connectionString !== process.env.SUPABASE_DATABASE_URL_DEV) throw Error("unsafe fixture");
      db.pool.options.ssl = false;
      await import("./server/index.mjs");
    `], {cwd:new URL("../../",import.meta.url),env:{
      PATH:process.env.PATH,HOME:process.env.HOME,APP_ENV:"test",NODE_ENV:"test",PORT:"18456",
      SESSION_SECRET:"cp049-fixture-only-session-secret-32",
      SUPABASE_DATABASE_URL_DEV:"postgresql://cp006_fixture:cp006-fixture-password@127.0.0.1:55432/cp006_fixture",
      PORTAL_RATE_LIMIT_HMAC_KEY:"cp049-fixture-only-rate-limit-key-32",
      PORTAL_RELEASE_ID:"cp049-legacy-fixture",CUSTOMER_PORTAL_PUBLIC_URL:origin,
      CUSTOMER_PORTAL_WA_WORKER_ENABLED:"false",PORTAL_DRAIN_DELAY_MS:"0",PORTAL_SHUTDOWN_TIMEOUT_MS:"1000",
    },stdio:["ignore","ignore","ignore"]});
    exited=once(runtime,"exit");
    let ready=false;
    for(let i=0;i<80;i++){
      assert.equal(runtime.exitCode,null,"fixture HTTP runtime exited");
      try{
        const response=await fetch(base+"/api/readyz",{signal:AbortSignal.timeout(1000)});
        if(response.ok && (await response.json()).releaseId==="cp049-legacy-fixture"){ready=true;break;}
      }catch{}
      await delay(250);
    }
    assert.ok(ready,"fixture HTTP runtime not ready");
    const fresh="e".repeat(64);
    await pool.query("insert into public.customer_feedback_links(token,order_number,status) values ($1,'QA-HTTP','pending')",[fresh]);
    const http=(path,init={})=>fetch(base+path,{...init,redirect:"error",signal:AbortSignal.timeout(5000)});
    const getHttp=await http("/api/customer-feedback/"+fresh);
    assert.equal(getHttp.status,200);
    assert.equal(getHttp.headers.get("cache-control"),"no-store");
    assert.equal(getHttp.headers.get("referrer-policy"),"no-referrer");
    assert.equal((await getHttp.json()).orderNumber,"QA-HTTP");
    const submit=()=>http("/api/customer-feedback/"+fresh,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({rating:5,feedback:"HTTP QA"})});
    const responses=await Promise.all([submit(),submit()]);
    assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
    assert.deepEqual(await (await http("/api/q/VALID001")).json(),{targetUrl:"/customer-feedback/"+a});
    assert.equal((await http("/api/q/BADURL01")).status,404);
    assert.equal((await http("/api/q/EXPIRED1")).status,410);
    assert.equal((await http("/api/q/VALID001",{method:"POST"})).status,405);
    assert.equal((await http("/api/customer-feedback/"+fresh,{headers:{Origin:"https://evil.invalid"}})).status,403);
  } finally {
    if(runtime && runtime.exitCode===null && runtime.signalCode===null){
      runtime.kill("SIGTERM"); await Promise.race([exited,delay(3000)]);
      if(runtime.exitCode===null && runtime.signalCode===null){ runtime.kill("SIGKILL");await exited; }
    }
    await pool.end();
  }
});
