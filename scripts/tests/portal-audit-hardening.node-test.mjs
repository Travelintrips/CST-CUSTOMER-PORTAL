import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, createServer } from "node:tls";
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
  assert.ok(index.includes("if (!await publicTrackingByPeer"));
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

test("database TLS configuration verifies a real loopback TLS handshake", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "portal-tls-fixture-"));
  const sockets = new Set();
  let server;
  try {
    const keyPath = join(dir, "key.pem");
    const certPath = join(dir, "cert.pem");
    // Generate disposable test credentials, never persist or use operational credentials.
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
      "-keyout", keyPath, "-out", certPath,
    ], { stdio: "ignore", timeout: 15000 });
    const ca = readFileSync(certPath, "utf8");
    server = createServer({ key: readFileSync(keyPath), cert: ca }, (socket) => socket.end());
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    server.on("tlsClientError", () => {}); // Expected during negative cases.
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const dsn = "postgresql://fixture:fixture@localhost:" + server.address().port +
      "/fixture?sslmode=disable&ssl=false&sslrootcert=untrusted";
    function handshake(config, servername = "localhost") {
      return new Promise((resolve, reject) => {
        const socket = connect({
          ...config.ssl, host: "127.0.0.1", port: server.address().port, servername,
        });
        socket.setTimeout(5000, () => socket.destroy(new Error("TLS fixture timeout")));
        socket.once("error", reject);
        socket.once("secureConnect", () => {
          const authorized = socket.authorized;
          socket.destroy();
          resolve(authorized);
        });
      });
    }
    const trusted = databaseConnectionConfig(dsn, { PORTAL_DATABASE_CA_PEM: ca.replace(/\n/g, "\\n") });
    await t.test("trusted certificate and matching hostname accepted", async () => {
      assert.equal(await handshake(trusted), true);
    });
    await t.test("untrusted certificate rejected even with insecure DSN flags", async () => {
      const untrusted = databaseConnectionConfig(dsn, {});
      assert.equal(untrusted.ssl.rejectUnauthorized, true);
      assert.equal(new URL(untrusted.connectionString).searchParams.has("sslmode"), false);
      assert.equal(new URL(untrusted.connectionString).searchParams.has("ssl"), false);
      assert.equal(new URL(untrusted.connectionString).searchParams.has("sslrootcert"), false);
      await assert.rejects(handshake(untrusted), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    });
    await t.test("trusted certificate with incorrect hostname rejected", async () => {
      await assert.rejects(handshake(trusted, "wrong.example.invalid"), {
        code: "ERR_TLS_CERT_ALTNAME_INVALID",
      });
    });
  } finally {
    for (const socket of sockets) socket.destroy();
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("signed portal JWT requires consistent identity, auth version and bounded numeric lifetime", () => {
  const previous = process.env.PORTAL_JWT_SECRET;
  const key = "synthetic-session-regression-test-key-only";
  process.env.PORTAL_JWT_SECRET = key;
  try {
    const token = createSession({ id: 42, email: "fixture@example.invalid", role: "customer", auth_version: 7 });
    assert.equal(verifySession(token)?.authVersion, 7);
    const [header, encoded] = token.split(".");
    const original = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    function signed(changes) {
      const body = Buffer.from(JSON.stringify({ ...original, ...changes })).toString("base64url");
      const sig = createHmac("sha256", key).update(header + "." + body).digest("base64url");
      return header + "." + body + "." + sig;
    }
    for (const changes of [
      { exp: "invalid" }, { exp: String(original.exp) }, { exp: original.iat },
      { exp: original.iat + 7 * 86400 + 1 }, { iat: original.exp + 1 }, { iat: undefined },
      { sub: "43" }, { customerId: 0, sub: "0" }, { customerId: "42" },
      { av: -1 }, { av: undefined }, { av: "7" }, { role: {} }, { email: " " },
    ]) assert.equal(verifySession(signed(changes)), null, JSON.stringify(changes));
    assert.equal(verifySession(signed({ exp: original.iat - 1 })), null);
  } finally {
    if (previous === undefined) delete process.env.PORTAL_JWT_SECRET;
    else process.env.PORTAL_JWT_SECRET = previous;
  }
});

test("OTP lookup and consume guard prohibit fallback to earlier challenges", () => {
  const source = readFileSync(new URL("../../server/auth-providers.mjs", import.meta.url), "utf8");
  for (const [start, end, table] of [
    ["handleEmailOtpVerify", "handleWaOtpRequest", "portal_email_otp_codes"],
    ["handleWaOtpVerify", "handleWaLogin", "wa_otp_codes"],
  ]) {
    const section = source.split("export async function " + start)[1]
      .split("export async function " + end)[0];
    const select = section.split("const latest = await query(")[1].split("const challenge =")[0];
    assert.ok(select.includes("expires_at, verified"));
    assert.ok(select.includes("order by created_at desc, id desc"));
    assert.ok(!select.includes("verified = false"));
    assert.ok(section.includes("challenge.verified !== false"));
    assert.ok(section.includes("from public." + table + " newer"));
    assert.ok(section.includes("(newer.created_at, newer.id) > (otp.created_at, otp.id)"));
    assert.ok(section.includes("otp.verified = false and otp.expires_at > clock_timestamp() and otp.attempts < 5"));
  }
});

import { EventEmitter } from "node:events";
import { crc32, deflateSync } from "node:zlib";
import { validDocumentName, validDocumentEnvelope, validateAndScanDocument, validObjectPath, validCustomerDocumentPath, validMediaEnvelope, validateAndScanMedia } from "../../server/document-upload-security.mjs";

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const size = Buffer.alloc(4), crc = Buffer.alloc(4);
  size.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([size, body, crc]);
}
const pngFixture = Buffer.concat([
  Buffer.from([137,80,78,71,13,10,26,10]),
  pngChunk("IHDR", Buffer.from([0,0,0,1,0,0,0,1,8,0,0,0,0])),
  pngChunk("IDAT", deflateSync(Buffer.from([0,128]))),
  pngChunk("IEND", Buffer.alloc(0)),
]);

test("document names must agree with MIME and cannot contain path separators", () => {
  assert.equal(validDocumentName("KTP.JPEG", "image/jpeg"), true);
  assert.equal(validDocumentName("invoice.pdf", "application/pdf"), true);
  for (const name of ["../invoice.pdf", "x\\invoice.pdf", "invoice.pdf.exe", "invoice\n.pdf", "invoice.png", ""]) {
    assert.equal(validDocumentName(name, "application/pdf"), false, name);
  }
});

test("document structural envelopes reject truncated, malformed and appended data", () => {
  assert.equal(validDocumentEnvelope(pngFixture, "image/png"), true);
  assert.equal(validDocumentEnvelope(pngFixture.subarray(0, -1), "image/png"), false);
  const broken = Buffer.from(pngFixture);
  broken[20] ^= 1;
  assert.equal(validDocumentEnvelope(broken, "image/png"), false);
  assert.equal(validDocumentEnvelope(Buffer.concat([pngFixture, Buffer.from("extra")]), "image/png"), false);
  assert.equal(validDocumentEnvelope(Buffer.from([255,216,255]), "image/jpeg"), false);
  assert.equal(validDocumentEnvelope(Buffer.from("%PDF-1.7\n"), "application/pdf"), false);
  const prefix = "%PDF-1.7\n";
  const pdf = Buffer.from(prefix + "xref\n0 1\n0000000000 65535 f\ntrailer\n<< /Size 1 >>\nstartxref\n" + prefix.length + "\n%%EOF\n");
  assert.equal(validDocumentEnvelope(pdf, "application/pdf"), true);
  assert.equal(validDocumentEnvelope(Buffer.concat([pdf, Buffer.from("extra")]), "application/pdf"), false);
});

test("document scan gates exact bytes and fails closed on unavailable or non-clean scanner", async () => {
  let reply = "stream: OK\0";
  let received = 0;
  function connect() {
    const socket = new EventEmitter();
    const chunks = [];
    socket.destroy = () => {};
    socket.write = (data, done) => {
      chunks.push(Buffer.from(data));
      if (done) {
        done();
        received++;
        const bytes = Buffer.concat(chunks);
        assert.equal(bytes.subarray(0, 10).toString(), "zINSTREAM\0");
        assert.equal(bytes.readUInt32BE(10), pngFixture.length);
        assert.deepEqual(bytes.subarray(14, 14 + pngFixture.length), pngFixture);
        assert.equal(bytes.readUInt32BE(14 + pngFixture.length), 0);
        assert.equal(bytes.length, 18 + pngFixture.length);
        if (reply !== null) queueMicrotask(() => {
          socket.emit("data", Buffer.from(reply));
          socket.emit("end");
        });
      }
      return true;
    };
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  }
  const file = new File([pngFixture], "fixture.png", { type: "image/png" });
  const socketPath = "/fixture/clamd.sock";
  const scan = () => validateAndScanDocument(file, file.type, file.size, { socketPath, timeoutMs: 30, connect });
  assert.deepEqual(await scan(), pngFixture);
  reply = "stream: Synthetic-Fixture FOUND\0";
  await assert.rejects(scan(), { code: "DOCUMENT_MALWARE_DETECTED", statusCode: 422 });
  for (reply of ["stream: unavailable ERROR\0", "stream: OK", "stream: OK\0extra", null]) {
    await assert.rejects(scan(), { code: "DOCUMENT_SCAN_UNAVAILABLE", statusCode: 503 });
  }
  assert.equal(received, 6);
  await assert.rejects(validateAndScanDocument(file, file.type, file.size, { socketPath: "", connect }), { code: "DOCUMENT_SCAN_UNAVAILABLE" });
  await assert.rejects(validateAndScanDocument(file, file.type, file.size + 1, { socketPath, connect }), { code: "DOCUMENT_INVALID_STRUCTURE" });
  assert.equal(received, 6);
});

test("private document upload and OCR use a shared mandatory scan gate", () => {
  const storage = readFileSync(new URL("../../server/storage.mjs", import.meta.url), "utf8");
  for (const name of ["uploadOrderDocument", "uploadDocument", "uploadVendorFeaturedPaymentProof", "uploadMarketplacePod",
    "uploadTruckingPaymentProof", "uploadTruckingPod", "uploadMarketplacePaymentProof", "uploadPaymentProof",
    "ocrKtp", "uploadAiChatDocument"]) {
    const section = storage.split("export async function " + name + "(")[1].split("export async function ")[0];
    assert.ok(section.includes("await validatedDocumentBytes(file, mimeType, size)"), name);
  }
  assert.ok(storage.includes("return validateAndScanDocument(file, mimeType, size);"));
});

test("document object keys reject ambiguous segments and enforce company membership", () => {
  const own = "customers/42/company-7/documents/order-documents/fixture.pdf";
  const shared = "customers/43/company-7/documents/order-documents/fixture.pdf";
  const other = "customers/42/company-8/documents/order-documents/fixture.pdf";
  const self = { customerId: 42, companyIds: [7] };
  assert.equal(validObjectPath(own, "customers/42/"), true);
  assert.equal(validObjectPath(shared, "customers/42/"), false);
  for (const path of ["customers/42/../43/x.pdf", "customers/42/%2e%2e/x.pdf", "customers/42//x.pdf",
    "customers/42/x.pdf\n", "customers/42/x\\file.pdf", "customers/42/", "/customers/42/x.pdf"]) {
    assert.equal(validObjectPath(path, "customers/"), false, path);
  }
  assert.equal(validCustomerDocumentPath(own, self), true);
  assert.equal(validCustomerDocumentPath(shared, self), false);
  assert.equal(validCustomerDocumentPath(shared, { ...self, allowCompanyShared: true }), true);
  assert.equal(validCustomerDocumentPath(other, { ...self, allowCompanyShared: true }), false);
  assert.equal(validCustomerDocumentPath(own, { ...self, companyIds: [] }), false);
  assert.equal(validCustomerDocumentPath("customers/42/unassigned/documents/ktp/a.png", self), true);
  assert.equal(validCustomerDocumentPath("customers/43/unassigned/documents/ktp/a.png", { ...self, allowCompanyShared: true }), false);
});

test("vendor media envelope validates format boundaries and declared MIME", () => {
  const webp = Buffer.from([82,73,70,70,14,0,0,0,87,69,66,80,86,80,56,76,2,0,0,0,47,0]);
  assert.equal(validMediaEnvelope(webp, "image/webp"), true);
  assert.equal(validMediaEnvelope(webp.subarray(0, -1), "image/webp"), false);
  assert.equal(validMediaEnvelope(webp, "image/png"), false);
  function box(type, data) {
    const header = Buffer.alloc(8); header.writeUInt32BE(8 + data.length);
    header.write(type, 4); return Buffer.concat([header, data]);
  }
  const video = Buffer.concat([box("ftyp", Buffer.from("isom0000")), box("moov", Buffer.from("fixture")), box("mdat", Buffer.from("fixture"))]);
  assert.equal(validMediaEnvelope(video, "video/mp4"), true);
  assert.equal(validMediaEnvelope(video, "video/quicktime"), false);
  assert.equal(validMediaEnvelope(video.subarray(0, -1), "video/mp4"), false);
  assert.equal(validMediaEnvelope(video, "video/mp4", 8), false);
  assert.equal(validDocumentName("fixture.mov", "video/quicktime"), true);
  assert.equal(validDocumentName("fixture.html", "constructor"), false);
});

test("media scan fails closed for unavailable scanners and rejects incorrect sizes before scanning", async () => {
  const file = new File([pngFixture], "fixture.png", { type: "image/png" });
  await assert.rejects(validateAndScanMedia(file, file.type, file.size, 5 * 1024 * 1024, { socketPath: "" }), { code: "DOCUMENT_SCAN_UNAVAILABLE" });
  await assert.rejects(validateAndScanMedia(file, file.type, file.size + 1), { code: "MEDIA_INVALID_STRUCTURE" });
  await assert.rejects(validateAndScanMedia(file, file.type, file.size, 1), { code: "MEDIA_INVALID_SIZE" });
});

test("vendor media publication and customer document list invoke their security gates", () => {
  const storage = readFileSync(new URL("../../server/storage.mjs", import.meta.url), "utf8");
  for (const name of ["uploadPublicAsset", "uploadVendorInvitationAsset", "uploadVendorCatalogImage", "uploadVendorCatalogAsset", "promoteVendorInvitationAsset"]) {
    const section = storage.split("export async function " + name + "(")[1].split("export async function ")[0];
    assert.ok(section.includes("await validateAndScanMedia("), name);
  }
  const index = readFileSync(new URL("../../server/index.mjs", import.meta.url), "utf8");
  const list = index.split('pathname === "/api/portal/me/documents"')[1].split("const customerInvoicePaymentMatch")[0];
  assert.ok(list.includes("validCustomerDocumentPath(path, { customerId: Number(user.id), companyIds, allowCompanyShared: true })"));
  assert.ok(list.indexOf("validCustomerDocumentPath(path") < list.indexOf("signedDocumentUrl(path)"));
});

import { createDistributedRateLimiter, trustedRateLimitPeer, normalizeRateLimitIp, CONSUME_RATE_LIMIT_SQL } from "../../server/distributed-rate-limit.mjs";

test("distributed limiter shares one bounded bucket across instances and fails closed", async () => {
  const secret = "synthetic-fixture-rate-limit-key-only-32";
  const counts = new Map();
  const query = async (sql, [scope, slot, max, windowMs]) => {
    assert.equal(sql, CONSUME_RATE_LIMIT_SQL);
    assert.equal(scope, "password-login:email");
    assert.ok(Number.isInteger(slot) && slot >= 0 && slot < 65536);
    assert.equal(windowMs, 900000);
    const count = counts.get(slot) || 0;
    if (count >= max) return { rowCount: 0, rows: [] };
    counts.set(slot, count + 1);
    return { rowCount: 1, rows: [{ attempts: count + 1 }] };
  };
  const a = createDistributedRateLimiter({ query, secret });
  const b = createDistributedRateLimiter({ query, secret });
  for (let i = 0; i < 10; i++) assert.equal(await (i % 2 ? a : b)("password-login:email:fixture@example.invalid", 10, 900000), true);
  assert.equal(await b("password-login:email:fixture@example.invalid", 10, 900000), false);
  assert.equal(counts.size, 1);
  await assert.rejects(a("password-login:email:fixture@example.invalid", 100, 900000), { statusCode: 503 });
  await assert.rejects(createDistributedRateLimiter({ query, secret: "" })("password-login:email:fixture@example.invalid", 10, 900000), { statusCode: 503 });
  await assert.rejects(createDistributedRateLimiter({ query: async () => { throw Error("fixture failure"); }, secret })("password-login:email:fixture@example.invalid", 10, 900000), { statusCode: 503 });
  await assert.rejects(createDistributedRateLimiter({ query: async () => ({ rowCount: 1, rows: [] }), secret })("password-login:email:fixture@example.invalid", 10, 900000), { statusCode: 503 });
});

test("distributed limiter rejects spoofed forwarding headers and normalizes peers", () => {
  assert.equal(normalizeRateLimitIp("::ffff:192.0.2.1"), "192.0.2.1");
  assert.equal(normalizeRateLimitIp("2001:0db8:0:0:0:0:0:1"), "2001:db8::1");
  const request = { socket: { remoteAddress: "192.0.2.1" }, headers: { "x-forwarded-for": "198.51.100.2, 203.0.113.7" } };
  assert.equal(trustedRateLimitPeer(request, ""), "192.0.2.1");
  assert.equal(trustedRateLimitPeer(request, "192.0.2.1"), "203.0.113.7");
  assert.equal(trustedRateLimitPeer(request, "192.0.2.1,203.0.113.7"), "198.51.100.2");
  request.headers["x-forwarded-for"] = "invalid, 203.0.113.7";
  assert.equal(trustedRateLimitPeer(request, "192.0.2.1"), "192.0.2.1");
});

test("distributed limiter protects all existing auth and public call sites", () => {
  const auth = readFileSync(new URL("../../server/auth-providers.mjs", import.meta.url), "utf8");
  const index = readFileSync(new URL("../../server/index.mjs", import.meta.url), "utf8");
  assert.equal((auth.match(/await enforceRateLimit\(/g) || []).length, 19);
  assert.ok(!auth.includes("rateBuckets"));
  assert.ok(!index.includes("publicQuoteAttempts"));
  assert.ok(index.includes("if (!await allowPublicQuote(request))"));
  assert.ok(index.includes("!await publicTrackingByPeer(trustedRateLimitPeer(request))"));
  assert.ok(index.includes("!await publicTrackingByOrder(orderNumber)"));
});

import { moneyCents, centsAsDecimal, invoiceBalance, reserveInvoiceAmount, confirmInvoiceAmount, validatePaymentReplay, isPortalManualPayment } from "../../server/billing-money.mjs";

test("billing money requires exact nonnegative fixed-point values and positive payment amount", () => {
  assert.equal(moneyCents("123.45"), 12345n);
  assert.equal(centsAsDecimal(12345n), "123.45");
  assert.equal(moneyCents("123.4500", { database: true }), 12345n);
  for (const invalid of [true, [], {}, "", "1e3", "1.001", "1.000", "-1", "90071992547409.92", "NaN", Infinity]) {
    assert.throws(() => moneyCents(invalid), { statusCode: 400 });
  }
  assert.throws(() => moneyCents("0.00", { positive: true }), { statusCode: 400 });
});

test("billing reservation cannot create zero or exceed exact available invoice balance", () => {
  const invoice = { grand_total: "100.00", amount_paid: "20.00", payment_status: "partial" };
  const balance = invoiceBalance(invoice, { paid: "20.00", reserved: "79.99", invalid_amounts: "0" });
  assert.equal(balance.available, 1n);
  assert.equal(reserveInvoiceAmount(balance, undefined), 1n);
  assert.equal(reserveInvoiceAmount(balance, "0.01"), 1n);
  assert.throws(() => reserveInvoiceAmount(balance, "0.02"), { statusCode: 409 });
  const fullyReserved = invoiceBalance(invoice, { paid: "20.00", reserved: "80.00", invalid_amounts: "0" });
  assert.throws(() => reserveInvoiceAmount(fullyReserved, null), { statusCode: 409 });
  assert.deepEqual(confirmInvoiceAmount(fullyReserved, "80.00"), { paid: 10000n, status: "paid" });
});

test("billing refuses historical drift, inconsistent statuses and invalid payment rows instead of rewriting balances", () => {
  const invoice = { grand_total: "100.00", amount_paid: "20.00", payment_status: "partial" };
  const totals = { paid: "20.00", reserved: "20.00", invalid_amounts: "0" };
  for (const invalid of [{ ...totals, paid: "19.99" }, { ...totals, reserved: "80.01" }, { ...totals, invalid_amounts: "1" }]) {
    assert.throws(() => invoiceBalance(invoice, invalid), { statusCode: 409 });
  }
  assert.throws(() => invoiceBalance({ ...invoice, payment_status: "paid" }, totals), { statusCode: 409 });
  assert.throws(() => confirmInvoiceAmount(invoiceBalance(invoice, totals), "20.01"), { statusCode: 409 });
});

test("billing replay rejects different invoice, amount or method", () => {
  const payment = { ref_id: 42, amount: "20.00", payment_method: "portal_manual" };
  const request = { invoiceId: 42, requestedAmount: "20", requestedMethod: "portal_manual" };
  assert.doesNotThrow(() => validatePaymentReplay(payment, request));
  assert.doesNotThrow(() => validatePaymentReplay(payment, { ...request, requestedAmount: undefined }));
  for (const changed of [{ ...request, invoiceId: 43 }, { ...request, requestedAmount: "20.01" }, { ...request, requestedMethod: "other" }]) {
    assert.throws(() => validatePaymentReplay(payment, changed), { statusCode: 409 });
  }
});

test("billing handlers authorize before replay, acquire invoice lock first and never rewrite invoice for unpaid transitions", () => {
  const source = readFileSync(new URL("../../server/billing-operations.mjs", import.meta.url), "utf8");
  const customer = source.split("export async function handleCustomerInvoices")[1].split("export async function handleAdminInvoices")[0];
  assert.ok(customer.indexOf("await loadInvoice(invoiceId, user, { db, forUpdate: true })") < customer.indexOf("if (existing.rows[0])"));
  assert.ok(customer.indexOf("validatePaymentReplay(existing.rows[0]") < customer.indexOf("replayed: true"));
  assert.ok(customer.indexOf("reserveInvoiceAmount(balance, body.amount)") < customer.indexOf("insert into public.payments"));
  const admin = source.split("export async function handleAdminPayments")[1].split("export async function handleCustomerPayments")[0];
  assert.ok(admin.indexOf("await loadInvoice(ref.rows[0].ref_id") < admin.indexOf("const paymentResult = await db("));
  assert.ok(admin.indexOf("confirmation = confirmInvoiceAmount") < admin.indexOf("update public.payments"));
  assert.ok(admin.indexOf("if (confirmation)") < admin.indexOf("update public.sales_documents"));
  assert.ok(admin.includes("await writeBillingActivity"));
});

import { tenantScopeSql } from "../../server/tenant-scope.mjs";

test("tenant scope centralizes company membership and disables email fallback on assigned rows", () => {
  const scope = tenantScopeSql({ alias: "r", legacyOwner: "customer_id", emails: ["customer_email"] });
  assert.ok(scope.includes("r.company_id is not null"));
  assert.ok(scope.includes("r.company_id = any($3::int[])"));
  assert.ok(scope.includes("tenant_member.portal_customer_id = $1 and tenant_member.is_active = true"));
  assert.ok(scope.includes("r.company_id is null and"));
  assert.ok(scope.includes("r.portal_customer_id is null and r.customer_id is null"));
  assert.ok(scope.includes("lower(nullif(trim($2::text), ''))"));
  assert.throws(() => tenantScopeSql({ alias: "r;select" }), /Invalid tenant column/);
  assert.throws(() => tenantScopeSql({ customerParam: 0 }), /Invalid tenant parameter/);
});

test("tenant scope is used by order, invoice, document and marketplace boundaries", () => {
  const server = readFileSync(new URL("../../server/index.mjs", import.meta.url), "utf8");
  const marketplace = readFileSync(new URL("../../server/marketplace-operations.mjs", import.meta.url), "utf8");
  const billing = readFileSync(new URL("../../server/billing-operations.mjs", import.meta.url), "utf8");
  assert.ok((server.match(/tenantScopeSql\(/g) || []).length >= 25);
  assert.ok(marketplace.includes('return tenantScopeSql({ alias, emails: ["buyer_email"]'));
  assert.ok(billing.includes('tenantScopeSql({ owner: "customer_id", companyParam: 2 })'));
  assert.ok(billing.includes('tenantScopeSql({ alias: "s", owner: "customer_id", companyParam: 2 })'));
  // No raw company-array OR bypass remains in these API files.
  for (const text of [server, marketplace, billing]) assert.ok(!/or\s+(?:\w+\.)?company_id\s*=\s*any/i.test(text));
});

test("CP-010 rejects invalid document sizes before reading or scanning bytes", async () => {
  let reads = 0;
  const file = { name: "fixture.pdf", async arrayBuffer() { reads++; throw new Error("unexpected read"); } };
  for (const size of [0, -1, 1.5, NaN, Infinity, "12", 5 * 1024 * 1024 + 1]) {
    await assert.rejects(validateAndScanDocument(file, "application/pdf", size), {
      statusCode: 413, code: "DOCUMENT_INVALID_SIZE",
    });
  }
  assert.equal(reads, 0);
});

test("CP-010 failed OTP delivery retains the latest expired challenge for both channels", () => {
  const source = readFileSync(new URL("../../server/auth-providers.mjs", import.meta.url), "utf8");
  for (const table of ["portal_email_otp_codes", "wa_otp_codes"]) {
    assert.equal(source.split("update public." + table + " set expires_at = now() where id = $1 and verified = false").length - 1, 2);
    assert.ok(!source.includes("delete from public." + table + " where id = $1"));
  }
});

test("CP-010 WhatsApp OTP uses the actual asynchronous Fonnte configuration resolver", () => {
  const source = readFileSync(new URL("../../server/auth-providers.mjs", import.meta.url), "utf8");
  const config = readFileSync(new URL("../../server/fonnte-config.mjs", import.meta.url), "utf8");
  const handler = source.split("export async function handleWaOtpRequest")[1].split("export async function handleWaOtpVerify")[0];
  assert.match(source, /import\s*\{[^}]*\bcustomerPortalFonnteConfigured\b[^}]*\}\s*from "\.\/fonnte-config\.mjs"/);
  assert.match(config, /export async function customerPortalFonnteConfigured\(/);
  assert.ok(handler.includes("!(await customerPortalFonnteConfigured())"));
  assert.ok(!handler.includes("!fonnteConfigured()"));
  assert.ok(handler.indexOf("!(await customerPortalFonnteConfigured())") < handler.indexOf("await sendWhatsAppOtp(phone, code)"));
});

test("CP-010 WhatsApp login claims token before identity and trusted-device writes inside one transaction", () => {
  const source = readFileSync(new URL("../../server/auth-providers.mjs", import.meta.url), "utf8");
  const login = source.split("export async function handleWaLogin")[1].split("export async function handleWaRegister")[0];
  assert.ok(login.includes("withTransaction(async (dbQuery)"));
  assert.ok(login.includes("limit 1 for update"));
  const lookup = login.indexOf("const challengeResult = await dbQuery(");
  const notRegistered = login.indexOf("return { notRegistered: true }");
  const claim = login.indexOf("const consumed = await dbQuery(");
  const check = login.indexOf("if (!consumed.rows[0])");
  const identity = login.indexOf('await linkIdentity(users[0].id, "whatsapp", challenge.phone, dbQuery)');
  const device = login.indexOf("insert into public.trusted_devices");
  const response = login.indexOf("json(response, 200");
  assert.ok(lookup >= 0 && lookup < notRegistered && notRegistered < claim && claim < check && check < identity && identity < device && device < response);
  assert.ok(login.slice(lookup, claim).includes("purpose = 'login'"));
  assert.ok(login.slice(claim, check).includes("purpose = 'login'"));
  assert.ok(login.slice(claim, check).includes("expires_at > clock_timestamp()"));
  assert.ok(login.includes("findUserByPhone(challenge.phone, dbQuery)"));
  assert.ok(login.includes("if (!accountIsUsable(users[0]))"));
});

test("CP-010 OTP issuance and consumption share a transaction-scoped identity lock", () => {
  const source = readFileSync(new URL("../../server/auth-providers.mjs", import.meta.url), "utf8");
  const lock = source.split("async function withOtpIdentityTransaction")[1].split("function oauthError")[0];
  assert.ok(lock.includes("withTransaction(async (dbQuery)"));
  assert.ok(lock.includes("set transaction isolation level read committed"));
  assert.ok(lock.includes("pg_advisory_xact_lock(hashtextextended($1::text, 0))"));
  assert.ok(lock.indexOf("pg_advisory_xact_lock") < lock.indexOf("return work(dbQuery)"));
  for (const [channel, identity, request, verify, next] of [
    ["email", "email", "handleEmailOtpRequest", "handleEmailOtpVerify", "handleWaOtpRequest"],
    ["wa-login", "phone", "handleWaOtpRequest", "handleWaOtpVerify", "handleWaLogin"],
  ]) {
    const issue = source.split("export async function " + request)[1].split("export async function " + verify)[0];
    const consume = source.split("export async function " + verify)[1].split("export async function " + next)[0];
    const call = 'withOtpIdentityTransaction("' + channel + '", ' + identity;
    assert.ok(issue.includes(call) && consume.includes(call));
    assert.ok(issue.indexOf(call) < issue.indexOf("select count(*)"));
    assert.ok(issue.indexOf("select count(*)") < issue.indexOf("insert into public."));
    assert.ok(consume.indexOf(call) < consume.indexOf(" as otp"));
    assert.ok(issue.includes("clock_timestamp() + interval"));
    assert.ok(consume.includes("otp.expires_at > clock_timestamp()"));
  }
});

test("CP-010 service requests hold tenant and parent locks until result commits; checkout imports the pool", () => {
  const source = readFileSync(new URL("../../server/index.mjs", import.meta.url), "utf8");
  assert.match(source, /import\s*\{[^}]*\bpool\b[^}]*\}\s*from "\.\/db\.mjs"/);
  const membership = source.split("async function getAccessibleCompanyIds")[1].split("function portalOwnerPredicate")[0];
  assert.ok(membership.includes("order by company_id for share"));
  const owned = source.split("async function getOwnedServiceRequest")[1].split("async function getServiceRequestItems")[0];
  assert.ok(owned.includes("getAccessibleCompanyIds(user, db, true)"));
  assert.ok(owned.includes("tenantScopeSql(") && owned.includes("limit 1 for update"));
  const wrapper = source.split("async function handleCustomerServiceRoutes(")[1].split("async function handleCustomerServiceRoutesInTransaction")[0];
  assert.ok(wrapper.includes("pool.connect()") && wrapper.includes("begin isolation level read committed"));
  assert.ok(wrapper.includes('await db(!handled || outcome.status >= 400 ? "rollback" : "commit")'));
  assert.ok(wrapper.indexOf('await db(!handled') < wrapper.indexOf("sendJson(response"));
  const routes = source.split("async function handleCustomerServiceRoutesInTransaction")[1].split("const consumePortalRateLimit")[0];
  assert.ok(!routes.includes("await query("));
  assert.ok(!routes.includes("sendJson(response"));
  assert.ok(routes.includes("getOwnedServiceRequest(user, targetRequestId, db)"));
  assert.ok(routes.includes("getOwnedServiceRequest(user, requestId, db)"));
  assert.ok(routes.includes("getServiceRequestItems(row.id, db)"));
  assert.ok(routes.includes("limit 1 for update"));
});

test("CP-011 payment ownership is copied from the authorized invoice and checked on replay and settlement", () => {
  const source = readFileSync(new URL("../../server/billing-operations.mjs", import.meta.url), "utf8");
  const totals = source.split("async function loadPaymentTotals")[1].split("async function paymentsForInvoice")[0];
  assert.ok(totals.includes("company_id is distinct from $2"));
  const detail = source.split("async function paymentsForInvoice")[1].split("async function linesForInvoice")[0];
  assert.ok(detail.includes("company_id is not distinct from $2"));
  const customer = source.split("export async function handleCustomerInvoices")[1].split("export async function handleAdminInvoices")[0];
  assert.ok(customer.includes("payment_method, raw, company_id"));
  assert.ok(customer.includes("invoice.company_id,"));
  assert.ok(customer.indexOf("requirePaymentCompanyMatch(existing.rows[0], invoice)") < customer.indexOf("validatePaymentReplay(existing.rows[0]"));
  assert.ok(customer.includes("loadPaymentTotals(db, invoice.id, invoice.company_id)"));
  const admin = source.split("export async function handleAdminPayments")[1].split("export async function handleCustomerPayments")[0];
  assert.ok(admin.indexOf("requirePaymentCompanyMatch(payment, invoice)") < admin.indexOf("if (payment.status === nextStatus)"));
  assert.ok(admin.includes("loadPaymentTotals(db, invoice.id, invoice.company_id)"));
  assert.ok(source.split("export async function handleCustomerPayments")[1].includes("p.company_id is not distinct from s.company_id"));
});

test("CP-011 exact money range agrees with the shared NUMERIC(14,2) schema", () => {
  assert.equal(moneyCents("999999999999.99"),99999999999999n);
  assert.equal(centsAsDecimal(99999999999999n),"999999999999.99");
  assert.throws(()=>moneyCents("1000000000000.00"),{statusCode:400});
  assert.throws(()=>moneyCents("1000000000000.00",{database:true}),{statusCode:409});
  assert.throws(()=>centsAsDecimal(100000000000000n),{statusCode:409});
});

test("CP-011 manual payment provenance cannot be inferred from a gateway enum or chosen method", () => {
  const manual = {ref_id:101,provider:"paylabs",provider_merchant_trade_no:"fixture-key",provider_order_id:"portal-101-fixture-key",payment_url:null,raw:{source:"customer_portal",idempotencyKey:"fixture-key"}};
  assert.equal(isPortalManualPayment(manual),true);
  for (const altered of [
    {raw:null}, {raw:{source:"provider",idempotencyKey:"fixture-key"}},
    {raw:{source:"customer_portal",idempotencyKey:"other-key"}},
    {provider_order_id:"gateway-id"}, {ref_id:102},
    {payment_url:"https://example.invalid/payment"}, {provider_merchant_trade_no:"other-key"},
  ]) assert.equal(isPortalManualPayment({...manual,...altered}),false);
  const source = readFileSync(new URL("../../server/billing-operations.mjs",import.meta.url),"utf8");
  const customer = source.split("export async function handleCustomerInvoices")[1].split("export async function handleAdminInvoices")[0];
  assert.ok(customer.indexOf("!isPortalManualPayment(existing.rows[0])") < customer.indexOf("validatePaymentReplay(existing.rows[0]"));
  const admin = source.split("export async function handleAdminPayments")[1].split("export async function handleCustomerPayments")[0];
  assert.ok(admin.indexOf("!isPortalManualPayment(payment)") < admin.indexOf("const updatedPayment = await db("));
  assert.ok(admin.includes("p.company_id, p.raw"));
});
