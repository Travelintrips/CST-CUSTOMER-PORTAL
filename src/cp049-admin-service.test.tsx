import React from "react";
import {afterEach,expect,it,vi} from "vitest";
import {cleanup,fireEvent,render,screen,waitFor,within} from "@testing-library/react";
import {ServiceOperationsTab} from "./pages/admin/ServiceOperationsTab";
vi.mock("@/lib/auth",()=>({getAuthHeaders:()=>({})}));
vi.mock("@/components/admin/MarketplaceDealPriceEditor",()=>({MarketplaceDealPriceEditor:()=>null}));
vi.mock("@/components/admin/MarketplaceVendorAssignment",()=>({MarketplaceVendorAssignment:()=>null}));
vi.mock("@/components/admin/ProductOrderDealPriceEditor",()=>({ProductOrderDealPriceEditor:()=>null}));
const row={service_key:"logistic-order",service_label:"Logistik",id:11,reference:"QA-REF-11",status:"submitted",status_known:true,customer_name:"QA Customer",customer_company:"Fixture",company_id:1,portal_customer_id:4,created_at:"2026-01-01",updated_at:"2026-01-01",management_path:"",summary:"Fixture request"};
const summary=[{service_key:"logistic-order",service_label:"Logistik",total:1,pending:1}];
const detail={service:"logistic-order",id:11,record:{order_number:"QA-REF-11",customer_name:"QA Customer",status:"submitted"},history:[],availableActions:[]};
const notification={id:21,type:"test",title:"Fixture notification",body:"Fixture notice body",read_at:null,created_at:"2026-01-01"};
const response=(x:unknown,status=200)=>new Response(JSON.stringify(x),{status,headers:{"Content-Type":"application/json"}});
function setup(fn:(url:string,o?:RequestInit)=>Promise<Response>){const f=vi.fn(fn);vi.stubGlobal("fetch",f);render(<ServiceOperationsTab/>);return f;}
afterEach(()=>{cleanup();vi.unstubAllGlobals()});
it("admin opens exact selected canonical service detail",async()=>{
 const f=setup(async(url)=>url.includes("notifications")?response({data:[]}):url.endsWith("/11")?response(detail):response({data:[row],summary,total:1,unreadNotifications:0}));
 fireEvent.click(await screen.findByRole("button",{name:/QA-REF-11/}));const dialog=await screen.findByRole("dialog");expect(within(dialog).getByText("QA-REF-11")).toBeTruthy();expect(f.mock.calls.some(([u])=>u.endsWith("/logistic-order/11"))).toBe(true);
 fireEvent.click(within(dialog).getByRole("button",{name:"Tutup detail"}));expect(screen.queryByRole("dialog")).toBeNull();
});
it("failed admin refresh removes stale rows instead of pretending empty queue",async()=>{
 let fail=false;setup(async(url)=>url.includes("notifications")?response({data:[]}):fail?response({error:"Fixture unavailable"},503):response({data:[row],summary,total:1,unreadNotifications:0}));
 await screen.findByText("QA-REF-11");fail=true;fireEvent.click(screen.getByRole("button",{name:"Refresh"}));await screen.findByText("Data antrean tidak tersedia.");expect(screen.queryByText("QA-REF-11")).toBeNull();expect(screen.queryByText("Tidak ada transaksi sesuai filter.")).toBeNull();
});
it("mismatched detail response cannot open action dialog",async()=>{
 setup(async(url)=>url.includes("notifications")?response({data:[]}):url.endsWith("/11")?response({...detail,id:12}):response({data:[row],summary,total:1,unreadNotifications:0}));
 fireEvent.click(await screen.findByRole("button",{name:/QA-REF-11/}));await screen.findByText("Identitas detail transaksi tidak sesuai.");expect(screen.queryByRole("dialog")).toBeNull();
});
it("failed notification mark-all retains unread count",async()=>{
 const f=setup(async(url)=>url.endsWith("mark-all-read")?response({},503):url.includes("notifications")?response({data:[notification]}):response({data:[row],summary,total:1,unreadNotifications:1}));
 await screen.findByText("QA-REF-11");fireEvent.click(screen.getByRole("button",{name:/Notifikasi/}));await screen.findByText("Fixture notification");fireEvent.click(screen.getByRole("button",{name:"Tandai semua dibaca"}));await screen.findByRole("alert");expect(screen.getByRole("button",{name:/Notifikasi\s*1/})).toBeTruthy();expect(f.mock.calls.filter(([u])=>u.endsWith("mark-all-read"))).toHaveLength(1);
});
