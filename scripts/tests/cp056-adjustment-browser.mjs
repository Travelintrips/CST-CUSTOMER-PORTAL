import assert from "node:assert/strict";
import {createRequire} from "node:module";
const {chromium}=createRequire("/app/package.json")("playwright-core");
export async function verifyAdjustmentBrowser({base,customer,finance,db}){
 const browser=await chromium.launch({executablePath:"/usr/bin/chromium",headless:true,args:["--no-sandbox","--disable-dev-shm-usage"]});
 try{
  for(const viewport of [{width:1440,height:900},{width:390,height:844}]){
   for(const [role,cookie,path] of [["Customer",customer,"/portal-invoice"],["FinanceOwner",finance,"/admin?tab=customer-billing"]]){
    const context=await browser.newContext({viewport,locale:"id-ID",serviceWorkers:"block"});
    const customerRole=role==="Customer", endpoint=customerRole?"/api/portal/me/invoices":"/api/portal/admin/invoices";
    const file=state=>"/qa-evidence/CP056-"+role+"-"+viewport.width+"-"+state+".png";
    try{
     await context.addCookies([{name:"portal_session",value:cookie.slice("portal_session=".length),url:base,httpOnly:true},{name:"portal_session_hint",value:"1",url:base}]);
     const page=await context.newPage(),errors=[],responses=[];
     page.on("pageerror",error=>errors.push(String(error)));
     page.on("response",r=>{const u=new URL(r.url());if(u.origin===base&&u.pathname.startsWith("/api/"))responses.push([u.pathname,r.status()]);});
     await page.route("**/*",route=>{const req=route.request();return new URL(req.url()).origin===base&&["GET","HEAD"].includes(req.method())?route.continue():route.abort();});
     const invoice=page.getByText("INV-QA-A",{exact:true}).first();
     const sizeCheck=async()=>{const size=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}));assert.ok(size.scroll<=size.width,"horizontal overflow");};
     try{
      await page.goto(base+path,{waitUntil:"domcontentloaded"});
      await invoice.waitFor({timeout:20000});
      await sizeCheck();await page.screenshot({path:file("healthy"),fullPage:true});
      await db.query("UPDATE customer_portal_payment_refunds SET company_id=3");
      const rejected=page.waitForResponse(r=>new URL(r.url()).pathname===endpoint&&r.status()===409);
      await page.reload({waitUntil:"domcontentloaded"});await rejected;
      const alert=page.getByRole("alert").filter({hasText:customerRole?/Daftar invoice gagal dimuat/:/Refund pembayaran perlu rekonsiliasi/});
      await alert.waitFor({timeout:20000});
      assert.equal(await invoice.count(),0);
      assert.equal(await page.getByText("Belum ada invoice atau order siap ditagih.",{exact:true}).count(),0);
      await sizeCheck();await page.screenshot({path:file("rejected"),fullPage:true});
      await db.query("UPDATE customer_portal_payment_refunds SET company_id=1");
      const recovered=page.waitForResponse(r=>new URL(r.url()).pathname===endpoint&&r.status()===200);
      await page.getByRole("button",{name:customerRole?"Muat ulang daftar invoice":"Refresh",exact:true}).click();await recovered;
      await invoice.waitFor({timeout:20000});assert.equal(await alert.count(),0);
      await sizeCheck();await page.screenshot({path:file("recovered"),fullPage:true});
      assert.deepEqual(errors,[]);assert.deepEqual(responses.filter(([,s])=>s>=500),[]);
      console.log("CP056_BROWSER_PASS",role,viewport.width,"healthy rejected recovered");
     }catch(error){console.log("CP056_BROWSER_FAILURE",role,viewport.width,page.url(),JSON.stringify(responses),JSON.stringify(errors),(await page.locator("body").innerText()).slice(0,1200));await page.screenshot({path:file("failure"),fullPage:true});throw error;}
    }finally{await db.query("UPDATE customer_portal_payment_refunds SET company_id=1");await context.close();}
   }
  }
 }finally{await browser.close();}
}
