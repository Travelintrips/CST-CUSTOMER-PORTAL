import assert from "node:assert/strict";
import {createRequire} from "node:module";
const requireBrowser=createRequire("/app/package.json");
const {chromium}=requireBrowser("playwright-core");
export async function verifyBrowserRoles({base,customer,vendor,finance,roleFilter}){
 assert.ok(!roleFilter||["Customer","Vendor","Finance"].includes(roleFilter),"unknown role filter");
 const browser=await chromium.launch({executablePath:"/usr/bin/chromium",headless:true,args:["--no-sandbox","--disable-dev-shm-usage"]});
 try {
  for(const viewport of [{width:1440,height:900},{width:390,height:844}]){
   for(const [role,cookie,path] of [["Customer",customer,"/portal-invoice"],["Vendor",vendor,"/vendor-dashboard"],["Finance",finance,"/admin?tab=customer-billing"]]){
    if(roleFilter&&role!==roleFilter)continue;
    const context=await browser.newContext({viewport,locale:"id-ID",serviceWorkers:"block"});
    try{
     const token=cookie.slice("portal_session=".length);
     await context.addCookies([{name:"portal_session",value:token,url:base,httpOnly:true},{name:"portal_session_hint",value:"1",url:base}]);
     const page=await context.newPage(),errors=[],responses=[];
     page.on("pageerror",error=>errors.push(String(error)));
     page.on("response",r=>{const u=new URL(r.url());if(u.origin===base&&u.pathname.startsWith("/api/"))responses.push([u.pathname,r.status()]);});
     // No mocked data. Route only rejects external requests and unexpected writes.
     await page.route("**/*",route=>{
      const request=route.request(),u=new URL(request.url());
      return u.origin===base&&["GET","HEAD"].includes(request.method())?route.continue():route.abort();
     });
     try {
     await page.goto(base+path,{waitUntil:"domcontentloaded"});
     if(role==="Customer"){
      await page.getByText("INV-QA-A",{exact:true}).first().waitFor({timeout:20000});
      assert.equal(await page.getByText("INV-QA-B",{exact:true}).count(),0);
      assert.ok(responses.some(([p,s])=>p==="/api/portal/me/invoices"&&s===200));
     }else if(role==="Vendor"){
      await page.getByRole("button",{name:/^(Profil|Profile)$/i}).first().click({timeout:20000});
      await page.getByText("Supplier #50",{exact:true}).first().waitFor({timeout:15000});
      assert.equal(await page.getByText("1234567890",{exact:true}).count(),0);
      assert.ok(responses.some(([p,s])=>p==="/api/portal/vendor/vendor-profile"&&s===200));
      const catalog=await page.evaluate(async()=>{const r=await fetch("/api/portal/vendor/catalog",{credentials:"include"});return {status:r.status,data:await r.json()};});
      assert.equal(catalog.status,200);assert.deepEqual(catalog.data.items.map(x=>x.id),[701]);
     }else{
      await page.getByText("INV-QA-A",{exact:true}).first().waitFor({timeout:20000});
      assert.equal(await page.getByText("INV-QA-B",{exact:true}).count(),0);
      assert.ok(responses.some(([p,s])=>p==="/api/portal/admin/invoices"&&s===200));
      assert.ok(responses.some(([p,s])=>p==="/api/portal/admin/payments"&&s===200));
     }
     assert.ok(responses.some(([p,s])=>p==="/api/portal/auth/bootstrap"&&s===200),"real session bootstrap");
     assert.deepEqual(errors,[]);
     assert.deepEqual(responses.filter(([,s])=>s>=500),[],"unexpected HTTP 5xx");
     const size=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}));
     assert.ok(size.scroll<=size.width,role+" overflow");
     await page.screenshot({path:"/qa-evidence/"+role+"-"+viewport.width+".png",fullPage:true});
     console.log("CP054_BROWSER_ROLE_PASS",role,viewport.width,JSON.stringify(responses.filter(([,s])=>s>=500).map(([p,s])=>[p,s])));
     } catch(error) {
       console.log("CP054_BROWSER_FAILURE",role,viewport.width,page.url(),JSON.stringify(responses),JSON.stringify(errors), (await page.locator("body").innerText()).slice(0,800));
       await page.screenshot({path:"/qa-evidence/failure-"+role+"-"+viewport.width+".png",fullPage:true});
       throw error;
     }
    }finally{await context.close()}
   }
  }
 }finally{await browser.close()}
}
