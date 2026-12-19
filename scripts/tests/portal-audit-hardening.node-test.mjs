import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isIsolatedTestAuthEnabled, databaseConnectionConfig, monetaryAmountMatches,
  paymentCredentialsMatch, matchesDocumentSignature, createBoundedRateLimiter } from "../../server/portal-security-contract.mjs";
import { createSession, verifySession, parseCookies } from "../../server/session.mjs";

test("synthetic auth is off in public DEV by default and always off in production", () => {
  assert.equal(isIsolatedTestAuthEnabled({APP_ENV:"development"}), false);
  assert.equal(isIsolatedTestAuthEnabled({APP_ENV:"development",CUSTOMER_PORTAL_DEV_SINGLE_LOGIN:"true",NODE_ENV:"test"}), false);
  assert.equal(isIsolatedTestAuthEnabled({APP_ENV:"production",NODE_ENV:"test",CUSTOMER_PORTAL_TEST_AUTH_ENABLED:"true"}), false);
  assert.equal(isIsolatedTestAuthEnabled({APP_ENV:"development",CUSTOMER_PORTAL_TEST_AUTH_ENABLED:"true"}), true);
  assert.equal(isIsolatedTestAuthEnabled({NODE_ENV:"test"}), true);
});
test("database DSN cannot override required TLS verification", () => {
  const config=databaseConnectionConfig("postgresql://fixture:fake@db.example.invalid/ci?sslmode=disable&sslrootcert=untrusted&application_name=portal",
    {PORTAL_DATABASE_CA_PEM:"test-ca"});
  assert.deepEqual(config.ssl,{rejectUnauthorized:true,ca:"test-ca"});
  assert.equal(new URL(config.connectionString).searchParams.get("sslmode"),null);
  assert.equal(new URL(config.connectionString).searchParams.get("sslrootcert"),null);
  assert.equal(new URL(config.connectionString).searchParams.get("application_name"),"portal");
  assert.throws(()=>databaseConnectionConfig("https://example.invalid"));
});
test("fresh paid transition requires exact positive monetary evidence", () => {
  for(const missing of [null,undefined,"",false,[],{},"1e3","1000.000",-1000,0,"1000.01","NaN"])
    assert.equal(monetaryAmountMatches(missing,"1000.00"),false);
  assert.equal(monetaryAmountMatches(1000,"1000.00"),true);
  assert.equal(monetaryAmountMatches("1000.10","1000.1"),true);
});
test("signed merchant and original payment environment must match", () => {
  const prod={merchantId:"prod-fixture",sandboxMode:false},sandbox={merchantId:"sandbox-fixture",sandboxMode:true};
  const payment={raw:{sandboxMode:false,paylabsMerchantId:"prod-fixture"}};
  assert.equal(paymentCredentialsMatch(payment,[prod],"prod-fixture"),true);
  assert.equal(paymentCredentialsMatch(payment,[sandbox],null),false);
  assert.equal(paymentCredentialsMatch(payment,[prod],"different"),false);
  assert.equal(paymentCredentialsMatch({raw:{}},[prod],null),false);
  assert.equal(paymentCredentialsMatch({raw:{sandboxMode:false}},[prod],null),true);
});
test("document signature must match declared MIME, not just extension", () => {
  const png=Buffer.from([137,80,78,71,13,10,26,10,0]);
  assert.equal(matchesDocumentSignature(png,"image/png"),true);
  assert.equal(matchesDocumentSignature(png,"application/pdf"),false);
  assert.equal(matchesDocumentSignature(Buffer.from("<html>sample"),"image/png"),false);
  assert.equal(matchesDocumentSignature(Buffer.from("%PDF-1.7"),"application/pdf"),true);
  assert.equal(matchesDocumentSignature(Buffer.from([255,216,255]),"image/jpeg"),true);
});
test("public tracking limiter counts attempts, expires windows and bounds active keys", () => {
  const allow=createBoundedRateLimiter({max:2,windowMs:10,capacity:2});
  assert.equal(allow("order-a",1),true);
  assert.equal(allow("order-a",2),true);
  assert.equal(allow("order-a",3),false);
  assert.equal(allow("order-b",3),true);
  assert.equal(allow("order-c",4),false);
  assert.equal(allow("order-c",12),true);
});
test("invalid cookies cannot throw or create prototype properties; JWT cannot have extra segments", () => {
  const previous=process.env.SESSION_SECRET;
  process.env.SESSION_SECRET="synthetic-local-test-secret-only-32";
  try {
    const cookies=parseCookies({headers:{cookie:"bad=%ZZ; portal_session=ok; __proto__=test"}});
    assert.equal(cookies.bad,undefined);
    assert.equal(cookies.portal_session,"ok");
    assert.equal(Object.getPrototypeOf(cookies),null);
    const jwt=createSession({id:1,email:"fixture@example.invalid",role:"customer",auth_version:1});
    assert.equal(verifySession(jwt).id,1);
    assert.equal(verifySession(jwt+".extra"),null);
  } finally {
    if(previous===undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET=previous;
  }
});
test("source connects durable guards before mutation and keeps vendor-rate status conditional",()=>{
  const source=(name)=>readFileSync(new URL("../../server/"+name,import.meta.url),"utf8");
  const paylabs=source("paylabs-service.mjs");
  assert.ok(paylabs.indexOf("if (!paymentCredentialsMatch(payment, verified") < paylabs.indexOf("if (targetStatus === \"paid\" && !monetaryAmountMatches"));
  assert.ok(paylabs.includes("jsonb_build_object('lastWebhook',$5::jsonb)"));
  const freight=source("freight-operations.mjs");
  assert.ok(freight.includes("where id=$1 and status='waiting_rate'"));
  assert.ok(freight.includes("if (changed.rowCount !== 1)"));
  const db=source("db.mjs");
  assert.ok(db.includes('pool.on("error"'));
  assert.ok(!db.includes("rejectUnauthorized: false"));
  assert.ok(db.includes("databaseConnectionConfig(connectionString)"));
  const index=source("index.mjs");
  assert.ok(index.includes("if (!isIsolatedTestAuthEnabled())"));
  assert.ok(index.includes("if (!publicTrackingByPeer"));
});

test("DEV database bootstrap cannot alias generic database credentials", () => {
  const source = readFileSync(new URL("../../server/secret-bootstrap.mjs", import.meta.url), "utf8");
  const aliases = source.split("const DEVELOPMENT_ALIAS_SOURCES = [")[1].split("];")[0];
  assert.ok(!aliases.includes("SUPABASE_DATABASE_URL_DEV"));
  assert.ok(source.includes('if (!env[key] || !loadedKeys.includes(key)) missing.push(key)'));
  const required = source.split("const DEVELOPMENT_STORAGE_SECRETS = [")[1].split("];")[0];
  assert.ok(required.includes('"SUPABASE_DATABASE_URL_DEV"'));
});

test("pending Paylabs links cannot be reused across merchant or environment", () => {
  const live = { merchantId: "live-fixture", sandboxMode: false };
  const testGateway = { merchantId: "test-fixture", sandboxMode: true };
  const pending = { raw: { sandboxMode: false, paylabsMerchantId: "live-fixture" } };
  assert.equal(paymentCredentialsMatch(pending, [live], null), true);
  assert.equal(paymentCredentialsMatch(pending, [testGateway], null), false);
  assert.equal(paymentCredentialsMatch(pending, [{ ...live, merchantId: "rotated" }], null), false);
  assert.equal(paymentCredentialsMatch({ raw: { sandboxMode: false } }, [live], null), true);
  assert.equal(paymentCredentialsMatch({ raw: {} }, [live], null), false);
  const service = readFileSync(new URL("../../server/paylabs-service.mjs", import.meta.url), "utf8");
  const reuseSites = service.split("if (existing?.payment_url && isTrustedPaylabsPaymentUrl(existing.payment_url)) {").slice(1);
  assert.equal(reuseSites.length, 3);
  for (const site of reuseSites) {
    const guard = site.indexOf("if (!paymentCredentialsMatch(existing, [credentials], null))");
    const commit = site.indexOf('await client.query("commit")');
    assert.ok(guard >= 0 && guard < commit);
    assert.ok(site.slice(guard, commit).includes("fail(409,"));
  }
});
