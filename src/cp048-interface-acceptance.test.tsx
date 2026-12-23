import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import RfqDetail from "./pages/mkt-rfq-detail";
import PortalInvoice from "./pages/portal-invoice";
import PortalDokumen from "./pages/portal-dokumen";
import PurchaseOrders from "./pages/mkt-my-purchase-orders";
const router=vi.hoisted(()=>({setLocation:vi.fn()}));
vi.mock("wouter",()=>({useLocation:()=>["/marketplace/my-rfqs/71",router.setLocation],useParams:()=>({rfqId:"71"}),useSearch:()=>"",Link:({href,children,...props}:{href:string;children:React.ReactNode})=><a href={href} {...props}>{children}</a>}));
vi.mock("@/lib/auth",()=>({isAuthenticated:()=>true,removeAuthToken:vi.fn()}));
vi.mock("@/i18n/LanguageContext",()=>({useLanguage:()=>({locale:"id-ID",t:(key:string,fallback?:string)=>fallback??key})}));
vi.mock("sonner",()=>({toast:{success:vi.fn(),info:vi.fn(),error:vi.fn()}}));
const rfq={id:71,rfq_number:"RFQ-CP048",status:"customer_review",approval_status:"pending",buyer_name:"Synthetic",buyer_email:"synthetic@example.invalid",buyer_company:"Fixture",created_at:"2026-12-22T00:00:00Z",proposed_quote_id:81};
const quote={id:81,rfqId:71,status:"submitted",paymentTerms:"DP 25%",isInternalVendor:true,vendorName:"Vendor fixture",grandTotal:120,lines:[{rfqLineId:21,itemName:"Synthetic item",offeredQty:"3",dealUnitPrice:"40",dealSubtotal:"120",currency:"IDR"}]};
const invoice={id:103,invoiceNumber:"INV-CP048",amount:100,outstanding:30,status:"partial",invoiceStatus:"invoiced",createdAt:"2026-12-22T00:00:00Z",dueDate:null};
const response=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json"}});
const data=(x:unknown)=>response({ok:true,data:x});
function mount(Component:React.ComponentType){
 const client=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0},mutations:{retry:false}}});
 render(<QueryClientProvider client={client}><Component/></QueryClientProvider>);
}
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.clearAllMocks();});
describe("CP048 new interface acceptance: proof-aware quotation and finance availability",()=>{
 it("locks decisions while loading, approves only the verified proposal and renders its PO",async()=>{
  let resolve!: (response:Response)=>void;
  const delayed=new Promise<Response>(r=>{resolve=r;}); let awarded=false;
  const requests:unknown[]=[];
  vi.stubGlobal("fetch",vi.fn(async(url:string,opts?:RequestInit)=>{
   if(url.endsWith("/customer-approve")){requests.push(JSON.parse(String(opts?.body)));awarded=true;return data({poId:91,poNumber:"PO-CP048"});}
   if(url.endsWith("/quotation"))return delayed;
   if(url.endsWith("/purchase-order"))return data({id:91,poNumber:"PO-CP048",status:"issued"});
   return data(awarded?{...rfq,status:"awarded"}:rfq);
  }));
  mount(RfqDetail);
  const approve=await screen.findByRole("button",{name:"Setujui & Buat PO"});
  expect((approve as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(approve);expect(requests).toHaveLength(0);
  await act(async()=>resolve(data(quote)));
  await waitFor(()=>expect((approve as HTMLButtonElement).disabled).toBe(false));
  expect(screen.getByText("Synthetic item")).toBeTruthy();
  fireEvent.click(approve);
  expect(await screen.findByText("PO-CP048")).toBeTruthy();
  expect(requests).toEqual([{expectedQuoteId:81}]);
  expect(screen.queryByRole("button",{name:"Setujui & Buat PO"})).toBeNull();
 });
 it.each([
  ["missing",response({error:"forbidden"},403)],
  ["wrong quote",data({...quote,id:82})],
  ["wrong RFQ",data({...quote,rfqId:72})],
  ["wrong currency",data({...quote,lines:[{...quote.lines[0],currency:"USD"}]})],
  ["wrong amount",data({...quote,grandTotal:121})],
  ["missing terms",data({...quote,paymentTerms:null})],
 ])("rejects %s evidence without a decision POST",async(_label,reply)=>{
  const fn=vi.fn(async(url:string,opts?:RequestInit)=>{if(opts?.method==="POST")throw Error("unexpected POST");return url.endsWith("/quotation")?reply:data(rfq);});
  vi.stubGlobal("fetch",fn);mount(RfqDetail);
  const approve=await screen.findByRole("button",{name:"Setujui & Buat PO"});
  await waitFor(()=>expect(fn.mock.calls.some(([url])=>url.endsWith("/quotation"))).toBe(true));
  if(_label==="missing terms") await screen.findByText("Synthetic item");
  else await screen.findByText("Rincian quotation tidak tersedia atau tidak sesuai.");
  await waitFor(()=>expect(screen.getByText(/Quotation belum terverifikasi/)).toBeTruthy());
  fireEvent.click(approve);fireEvent.click(screen.getByRole("button",{name:"Tolak"}));
  expect((approve as HTMLButtonElement).disabled).toBe(true);
  expect(fn.mock.calls.some(([,opts])=>opts?.method==="POST")).toBe(false);
 });
 it("distinguishes an invoice API failure from an empty ledger and supports retry",async()=>{
  let fail=true;
  vi.stubGlobal("fetch",vi.fn(async()=>fail?response({error:"unavailable"},503):response([invoice])));
  mount(PortalInvoice);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByText("portalInvoice.emptyTitle")).toBeNull();
  expect(screen.queryByText("portalInvoice.totalUnpaid")).toBeNull();
  fail=false;fireEvent.click(screen.getByRole("button",{name:"Muat ulang daftar invoice"}));
  expect(await screen.findByText("INV-CP048")).toBeTruthy();
 });
 it("does not publish an aggregate balance when one invoice requires reconciliation",async()=>{
  vi.stubGlobal("fetch",vi.fn(async()=>response([invoice,{...invoice,id:104,invoiceNumber:"INV-HOLD",reconciliationRequired:true,outstanding:50}])));
  mount(PortalInvoice);
  expect(await screen.findByText("INV-HOLD")).toBeTruthy();
  expect(screen.getByText(/Total saldo belum dapat diverifikasi/)).toBeTruthy();
  expect(screen.queryByText("portalInvoice.totalUnpaid")).toBeNull();
 });
 it("searches actual PO list and routes to the exact selected purchase order",async()=>{
  const po={id:91,poNumber:"PO-CP048-A",rfqId:71,rfqNumber:"RFQ-CP048",status:"issued",grandTotal:120,currencySnapshot:"IDR",createdAt:invoice.createdAt,vendorName:"QA Vendor"};
  vi.stubGlobal("fetch",vi.fn(async()=>data([po,{...po,id:92,poNumber:"PO-CP048-B",rfqNumber:"RFQ-B",vendorName:"Other"}])));
  mount(PurchaseOrders);
  await screen.findAllByText("PO-CP048-A");
  expect(screen.getAllByText("PO-CP048-B")).toHaveLength(2);
  fireEvent.change(screen.getByPlaceholderText("mktPurchaseOrders.searchPlaceholder"),{target:{value:"PO-CP048-A"}});
  expect(screen.queryAllByText("PO-CP048-B")).toHaveLength(0);
  const links=screen.getAllByRole("link");
  expect(links.some(link=>link.getAttribute("href")==="/marketplace/my-purchase-orders/91")).toBe(true);
  expect(links.some(link=>link.getAttribute("href")==="/marketplace/my-purchase-orders/92")).toBe(false);
 });
 it("retains independent operational documents while invoice availability is unknown and retries independently",async()=>{
  let fail=true;
  const doc={id:"qa-1",type:"pod",title:"POD-CP048",reference:"QA",status:"available",createdAt:invoice.createdAt,url:"/api/portal/me/documents/qa-1"};
  vi.stubGlobal("fetch",vi.fn(async(url:string)=>url.endsWith("/invoices")?(fail?response({error:"unavailable"},503):response([invoice])):response([doc])));
  mount(PortalDokumen);
  expect(await screen.findByText(/Daftar invoice belum dapat diverifikasi/)).toBeTruthy();
  expect(await screen.findByText("POD-CP048")).toBeTruthy();
  expect(screen.queryByText("portalDokumen.emptyTitle")).toBeNull();
  fail=false;fireEvent.click(screen.getByRole("button",{name:"Muat ulang daftar invoice"}));
  expect(await screen.findByText("INV-CP048")).toBeTruthy();
  fireEvent.change(screen.getByPlaceholderText("portalDokumen.searchPlaceholder"),{target:{value:"POD-CP048"}});
  expect(screen.queryByText("INV-CP048")).toBeNull();
  expect(screen.getByText("POD-CP048")).toBeTruthy();
 });
});
