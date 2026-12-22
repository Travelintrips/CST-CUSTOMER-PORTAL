import React from "react";
import {afterEach,expect,it,vi} from "vitest";
import {cleanup,fireEvent,render,screen,waitFor,within} from "@testing-library/react";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import VendorQuote from "./pages/mkt-vendor-quote";
import VendorPo from "./pages/mkt-vendor-po";
vi.mock("wouter",()=>({useParams:()=>({token:"synthetic-token"})}));
vi.mock("@/hooks/use-toast",()=>({useToast:()=>({toast:vi.fn()})}));
vi.mock("@/i18n/LanguageContext",()=>({useLanguage:()=>({locale:"id-ID",t:(k:string,f?:string)=>f??k})}));
const date="2026-12-22T00:00:00Z";
const q={quote:{id:81,rfqId:71,vendorId:6,status:"opened",validUntil:"2027-01-01",paymentTerms:null,notes:null},vendor:{id:6,name:"QA Supplier"},rfq:{id:71,rfqNumber:"RFQ-VENDOR-QA",buyerName:"QA Buyer",createdAt:date},rfqLines:[{id:21,itemName:"Fixture item",requestedQty:"3",itemUnit:"unit"}],quoteLines:[{id:8,rfqLineId:21,offeredUnitPrice:"40",offeredQty:"3",subtotal:"120",currency:"IDR"}],meta:{canEdit:true,canSubmit:true,allowedCurrencies:["IDR"]}};
const po={poNumber:"PO-VENDOR-QA",status:"issued",vendorNameSnapshot:"QA Supplier",paymentTermsSnapshot:"DP 25%",paymentTermCode:"dp_after_receipt",paymentDpPercent:25,paymentStatus:"unpaid",paymentPaidAmount:0,paymentRemainingAmount:120,paymentRequiredBeforeHandoverAmount:30,paymentRequiredBeforeHandoverRemaining:30,paymentHandoverSatisfied:false,currencySnapshot:"IDR",totalAmount:"120",taxAmount:"0",grandTotal:"120",createdAt:date,confirmedAt:null,lines:[{lineNumber:1,itemName:"Fixture item",qty:"3",unit:"unit",unitPrice:"40",subtotal:"120"}]};
const reply=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json"}});
function setup(C:React.ComponentType,fn:(url:string,o?:RequestInit)=>Promise<Response>){
 const fetchMock=vi.fn(fn);vi.stubGlobal("fetch",fetchMock);
 const qc=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0},mutations:{retry:false}}});
 render(<QueryClientProvider client={qc}><C/></QueryClientProvider>);return fetchMock;
}
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it("vendor submits exact quotation quantities and DP term then sees readonly receipt",async()=>{
 let submitted=false;
 const f=setup(VendorQuote,async(_url,o)=>o?.method==="POST"?(submitted=true,reply({ok:true})):reply({ok:true,data:submitted?{...q,quote:{...q.quote,status:"submitted",paymentTerms:"DP 25%"},meta:{...q.meta,canEdit:false,canSubmit:false}}:q}));
 fireEvent.click(await screen.findByRole("button",{name:"Isi Penawaran"}));
 const send=screen.getByRole("button",{name:"Kirim Penawaran"});expect((send as HTMLButtonElement).disabled).toBe(true);
 fireEvent.change(screen.getByRole("combobox"),{target:{value:"dp_after_receipt"}});
 const dp=screen.getAllByRole("spinbutton").find(el=>(el as HTMLInputElement).value==="30");expect(dp).toBeTruthy();fireEvent.change(dp!,{target:{value:"25"}});
 fireEvent.click(send);fireEvent.click(await screen.findByRole("button",{name:"Ya, Kirim"}));
 await screen.findByText("Penawaran Terkirim");expect(screen.queryByRole("button",{name:"Isi Penawaran"})).toBeNull();
 const post=f.mock.calls.find(([,o])=>o?.method==="POST");expect(post?.[0]).toBe("/api/vendor-quote/synthetic-token/submit");expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({paymentTerms:"dp_after_receipt",paymentDpPercent:25,lines:[{rfqLineId:21,offeredQty:3,offeredUnitPrice:40,currency:"IDR"}]});
});
it("vendor accepts the presented PO once and sees the resulting status",async()=>{
 let accepted=false;const f=setup(VendorPo,async(url,o)=>url.endsWith("/shipments")?reply({ok:true,data:[]}):o?.method==="POST"?(accepted=true,reply({ok:true,status:"vendor_accepted",poNumber:po.poNumber})):reply(accepted?{...po,status:"vendor_accepted",confirmedAt:date}:po));
 fireEvent.click(await screen.findByRole("button",{name:"Terima"}));fireEvent.click(await screen.findByRole("button",{name:"Ya, Terima PO"}));
 await waitFor(()=>expect(screen.getAllByText("Diterima Vendor").length).toBeGreaterThan(0));expect(screen.queryByRole("button",{name:"Terima"})).toBeNull();
 expect(f.mock.calls.filter(([,o])=>o?.method==="POST").map(([url])=>url)).toEqual(["/api/mkt/vendor-po/synthetic-token/accept"]);
});
it("expired vendor PO presents no response actions",async()=>{
 const f=setup(VendorPo,async()=>reply({message:"expired",code:"EXPIRED"},410));await screen.findByText("Link Kadaluarsa");expect(screen.queryByRole("button",{name:"Terima"})).toBeNull();expect(f.mock.calls.every(([,o])=>o?.method!=="POST")).toBe(true);
});
