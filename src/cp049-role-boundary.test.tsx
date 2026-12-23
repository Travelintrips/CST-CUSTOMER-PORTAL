import React from "react";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {render,cleanup,waitFor} from "@testing-library/react";
import App from "./App";
import {clearPortalAuthBootstrap} from "./lib/auth";
import {HelmetProvider} from "./lib/helmet-stub";
vi.mock("@/lib/supabase",()=>({supabase:null}));
const response=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json"}});
let role="customer";
let authed=false;
let forcedDestination:string|null=null;
class Observer {observe(){} unobserve(){} disconnect(){}}
beforeEach(()=>{
 vi.stubGlobal("EventSource",class extends EventTarget {close(){}}); vi.stubGlobal("IntersectionObserver",Observer);vi.stubGlobal("ResizeObserver",Observer);
 vi.stubGlobal("matchMedia",vi.fn(()=>({matches:false,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){},dispatchEvent(){return false;}})));
 vi.spyOn(window,"scrollTo").mockImplementation(()=>{});
 vi.stubGlobal("fetch",vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(typeof input==="string"?input:input instanceof Request?input.url:String(input),"http://localhost");
  if(url.pathname==="/api/portal/auth/bootstrap"){
   if(!authed)return response({error:"No session"},401);
   const user={id:9001,role,name:"QA",email:"qa@example.invalid",phone:null,company:"Fixture",customerType:"company"};
   return response({authenticated:true,user,role,onboardingComplete:true,onboardingStatus:"complete",customerType:"company",customerContext:{status:"active",companyId:9,company:{id:9,name:"Fixture"},activeMemberships:[],pendingRequest:null},vendorApprovalStatus:"approved",vendorExisting:role==="vendor",customerExisting:role!=="vendor",profileCompletion:{ktpAddress:null,companyAddress:"Fixture",hasKtpAddress:false,hasCompanyAddress:true,needsCustomerType:false},allowedDestination:forcedDestination??(role==="admin"?"/admin":role==="vendor"?"/vendor-dashboard":"/dashboard"),safeReturnTo:null});
  }
  if(url.pathname==="/api/portal/content")return response({});
  if(url.pathname==="/api/portal/auth/me"&&authed)return response({id:9001,role,name:"QA",email:"qa@example.invalid"});
  return response({error:"synthetic denied",message:"synthetic denied"},404);
 }));
});
afterEach(()=>{forcedDestination=null;cleanup();clearPortalAuthBootstrap();document.cookie="portal_session_hint=; Max-Age=0; path=/";localStorage.clear();sessionStorage.clear();vi.restoreAllMocks();vi.unstubAllGlobals();});

const guards=[
 ["guest invoice","/portal-invoice","customer",false,null,"/login"],
 ["guest admin","/admin","customer",false,null,"/login"],
 ["guest RFQ","/marketplace/my-rfqs/71","customer",false,null,"/login"],
 ["customer admin","/admin","customer",true,null,"/dashboard"],
 ["customer logistics admin","/logistic-order/admin","customer",true,null,"/dashboard"],
 ["customer trucking admin","/admin/trucking","customer",true,null,"/dashboard"],
 ["customer vendor dashboard","/vendor-dashboard","customer",true,null,"/dashboard"],
 ["vendor customer dashboard","/dashboard","vendor",true,null,"/vendor-dashboard"],
 ["admin customer invoice","/portal-invoice","admin",true,null,"/admin"],
 ["pending customer invoice","/portal-invoice","customer",true,"/pending-approval","/pending-approval"],
 ["incomplete customer RFQ","/marketplace/my-rfqs/71","customer",true,"/onboarding","/onboarding"],
] as const;
it.each(guards)("%s redirects without unauthorized invoice/RFQ fetch",async(_name,path,r,signedIn,destination,expected)=>{
 role=r;authed=signedIn;forcedDestination=destination;
 if(authed)document.cookie="portal_session_hint=1; path=/";
 window.history.replaceState(null,"",path);
 render(<HelmetProvider><App/></HelmetProvider>);
 await waitFor(()=>expect(window.location.pathname).toBe(expected),{timeout:3000});
 const calls=vi.mocked(fetch).mock.calls.map(([input])=>String(input));
 if(path==="/portal-invoice")expect(calls.some(url=>url.includes("/api/portal/me/invoices"))).toBe(false);
 if(path.startsWith("/marketplace/my-rfqs/"))expect(calls.some(url=>url.includes("/api/mkt/portal/rfqs/71"))).toBe(false);
},5000);
