import { test } from "node:test";
import assert from "node:assert/strict";
import { boundedProbe, inspectPublicProduction } from "../../server/public-monitor.mjs";
import { waitForStableRelease } from "../monitor-production.mjs";
const expected = "a".repeat(40), older = "b".repeat(40);
const origin = "https://fixture.invalid";
const paths = {
  "/api/healthz": {status:"ok",runtimeState:"ready",appEnv:"production",databaseEnvironment:"production",releaseId:expected},
  "/api/readyz": {status:"ready",database:"connected",runtimeState:"ready",appEnv:"production",databaseEnvironment:"production",storage:"private",releaseId:expected},
  "/api/portal/auth/capabilities": {google:true,emailOtp:true,password:true,devLogin:false},
  "/api/portal/release-info": {releaseId:expected},
};
const fixture = (overrides = {}) => async (_, path) => ({
  statusCode:200,durationMs:1, ...(path === "/" ? {html:true} : {body:paths[path]}), ...overrides[path],
});
const verify = (probe = fixture(), mode = "release") => inspectPublicProduction({origin,expectedRelease:expected,mode,probe});
test("promotion requires healthy core surfaces and the exact release marker in every marker response",async()=>{
  const r=await verify();
  assert.equal(r.ok,true); assert.equal(r.probes.length,5); assert.deepEqual(r.releaseIds,[expected]);
});
test("mixed instance release and later drift fail even though all responses are HTTP 200",async()=>{
  assert.equal((await verify(fixture({"/api/readyz":{body:{...paths["/api/readyz"],releaseId:older}}}))).reason,"mixed-release");
  assert.equal((await verify(fixture({"/api/portal/release-info":{body:{releaseId:older}}}))).ok,false);
});
test("availability is independent of main SHA; an old consistent release is not downtime",async()=>{
  const overrides=Object.fromEntries(Object.entries(paths).filter(([,b])=>b.releaseId).map(([p,b])=>[p,{body:{...b,releaseId:older}}]));
  assert.equal((await verify(fixture(overrides),"availability")).ok,true);
  assert.equal((await verify(fixture(overrides),"release-only")).ok,false);
});
test("storage degradation is reported separately and prevents promotion",async()=>{
  const probe=fixture({"/api/readyz":{body:{...paths["/api/readyz"],storage:"unavailable",storageDegraded:true}}});
  assert.equal((await verify(probe,"availability")).reason,"storage-degraded");
  assert.equal((await verify(probe,"availability")).ok,true);
  assert.equal((await verify(probe)).ok,false);
});
test("failed health cannot be overwritten by later degraded auth; collect every probe",async()=>{
  const r=await verify(fixture({"/api/healthz":{statusCode:503,reason:"http-status"},"/api/portal/auth/capabilities":{body:{google:false}}}));
  assert.equal(r.ok,false); assert.equal(r.probes.length,5); assert.equal(r.probes.filter(p=>!p.ok).length,2);
});
test("reject starting runtime, wrong environment, missing marker and synthetic login",async()=>{
  for(const override of [
    {"/api/healthz":{body:{...paths["/api/healthz"],runtimeState:"starting"}}},
    {"/api/readyz":{body:{...paths["/api/readyz"],appEnv:"development"}}},
    {"/api/readyz":{body:{...paths["/api/readyz"],databaseEnvironment:"development"}}},
    {"/api/healthz":{body:{...paths["/api/healthz"],releaseId:undefined}}},
    {"/api/portal/auth/capabilities":{body:{...paths["/api/portal/auth/capabilities"],devLogin:true}}},
  ]) assert.equal((await verify(fixture(override))).ok,false);
});
test("invalid expected SHA never calls probe",async()=>{
  const r=await inspectPublicProduction({origin,expectedRelease:"unknown",mode:"release",probe:()=>{throw Error("unexpected")}});
  assert.equal(r.reason,"invalid-expected-release");
});
test("probe uses GET only, disables redirects and cache and rejects unexpected status without body leakage",async()=>{
  const result=await boundedProbe(origin,"/api/healthz",{fetchImpl:async(url,opts)=>{
    assert.equal(url.origin,origin); assert.equal(opts.method,"GET"); assert.equal(opts.redirect,"manual"); assert.equal(opts.cache,"no-store");
    return new Response("private-canary",{status:302});
  }});
  assert.equal(result.reason,"http-status");assert.equal(JSON.stringify(result).includes("private-canary"),false);
});
test("malformed, oversized and timeout responses fail without returning payload or errors",async()=>{
  for(const [body,reason] of [["private-canary","invalid-json"],["x".repeat(270000),"response-too-large"]]){
    const r=await boundedProbe(origin,"/api/healthz",{fetchImpl:async()=>new Response(body)});
    assert.equal(r.reason,reason);assert.equal("body" in r,false);
  }
  const r=await boundedProbe(origin,"/api/healthz",{timeoutMs:5,fetchImpl:async(_,opts)=>new Promise((_,reject)=>{
    const timer=setTimeout(()=>reject(Error("private-canary")),50);
    opts.signal.addEventListener("abort",()=>{clearTimeout(timer);reject(Error("private-canary"));},{once:true});
  })});
  assert.equal(r.reason,"timeout");assert.equal(JSON.stringify(r).includes("private-canary"),false);
});
test("homepage is recognized only by an HTML doctype",async()=>{
  assert.equal((await boundedProbe(origin,"/",{fetchImpl:async()=>new Response("<!doctype html><html>fixture</html>")})).html,true);
  assert.equal((await boundedProbe(origin,"/",{fetchImpl:async()=>new Response("not html")})).reason,"invalid-homepage");
});
test("three consecutive successful snapshots required and a failure resets the streak",async()=>{
  const results=[true,true,false,true,true,true];let n=0;
  assert.equal(await waitForStableRelease(async()=>({ok:results[n++]}),{attempts:6,pause:async()=>{},log:()=>{}}),true);
  assert.equal(n,6);
  n=0;assert.equal(await waitForStableRelease(async()=>({ok:results[n++]}),{attempts:5,pause:async()=>{},log:()=>{}}),false);
});
test("deadline prevents certifying a late successful snapshot",async()=>{
  let time=0;
  assert.equal(await waitForStableRelease(async()=>{time=10;return {ok:true}},{deadlineMs:5,consecutiveRequired:1,now:()=>time,pause:async()=>{},log:()=>{}}),false);
});
