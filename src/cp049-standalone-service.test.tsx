import React from "react";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {cleanup,fireEvent,render,screen,waitFor} from "@testing-library/react";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import Feedback from "./pages/customer-feedback";
import Receipt from "./pages/goods-receipt-form";
import VendorInvoice from "./pages/vendor-invoice-form";
import PurchaseRequest from "./pages/purchase-request-form";
import CustomerData from "./pages/customer-data-form";
import Track from "./pages/service-request-track";
const state=vi.hoisted(()=>({token:"token-A",search:"number=REQ-A",auth:true,navigate:vi.fn()}));
vi.mock("wouter",()=>({useParams:()=>({token:state.token}),useSearch:()=>state.search,useLocation:()=>["/service-request-track",state.navigate],Link:({children}:any)=><>{children}</>}));
vi.mock("@/lib/auth",()=>({isAuthenticated:()=>state.auth}));
vi.mock("@/i18n/LanguageContext",()=>({useLanguage:()=>({t:(k:string,f?:string)=>f??k,locale:"id-ID"})}));
const response=(x:unknown,status=200)=>new Response(JSON.stringify(x),{status,headers:{"Content-Type":"application/json"}});
const form=(type:string,token=state.token)=>({token,formType:type,status:"pending",refNumber:"PO-"+token,title:"Fixture "+type,targetName:"Fixture receiver",currency:"IDR",payload:{grandTotal:100,items:[{name:"Fixture item",unit:"pcs",qtyOrdered:3,qty:3,unitCost:20,subtotal:60}]}});
function setup(C:React.ComponentType,fn:(url:string,o?:RequestInit)=>Promise<Response>){
 const f=vi.fn(fn);vi.stubGlobal("fetch",f);const qc=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0},mutations:{retry:false}}});
 const tree=()=> <QueryClientProvider client={qc}><C/></QueryClientProvider>;
 const view=render(tree());return {f,rerender:()=>view.rerender(tree())};
}
const posts=(f:any)=>f.mock.calls.filter(([,o]:any)=>o?.method==="POST");
beforeEach(()=>{state.token="token-A";state.search="number=REQ-A";state.auth=true;state.navigate.mockClear()});
afterEach(()=>{cleanup();vi.unstubAllGlobals()});
it("feedback sends selected rating and text only after selection",async()=>{
 const {f}=setup(Feedback,async(_,o)=>o?.method==="POST"?response({success:true}):response({token:state.token,status:"pending",orderNumber:"ORDER-A"}));
 const send=await screen.findByRole("button",{name:"Kirim Penilaian"});expect((send as HTMLButtonElement).disabled).toBe(true);
 fireEvent.click(screen.getAllByRole("button",{name:"★"})[3]);fireEvent.change(screen.getByRole("textbox"),{target:{value:"Fixture review"}});fireEvent.click(send);
 await screen.findByText("Terima Kasih!");expect(JSON.parse(posts(f)[0][1].body)).toEqual({rating:4,feedback:"Fixture review"});
});
it("feedback does not show success on unacknowledged response",async()=>{
 const {f}=setup(Feedback,async(_,o)=>o?.method==="POST"?response({success:false}):response({token:state.token,status:"pending"}));
 const send=await screen.findByRole("button",{name:"Kirim Penilaian"});fireEvent.click(screen.getAllByRole("button",{name:"★"})[0]);fireEvent.click(send);
 await screen.findByText("Konfirmasi penyimpanan tidak diterima.");expect(screen.queryByText("Terima Kasih!")).toBeNull();expect(posts(f)).toHaveLength(1);
});
it("receipt submits actual accepted quantity",async()=>{
 const {f}=setup(Receipt,async(_,o)=>o?.method==="POST"?response({success:true}):response(form("goods_receipt")));
 const send=await screen.findByRole("button",{name:"Kirim Data Penerimaan"});fireEvent.change(screen.getByRole("spinbutton"),{target:{value:"2"}});fireEvent.click(send);await screen.findByText("Data Penerimaan Terkirim!");
 expect(JSON.parse(posts(f)[0][1].body).receiptLines).toEqual([{name:"Fixture item",unit:"pcs",qtyOrdered:3,qtyReceived:2,qtyRejected:0,unitCost:20}]);
});
it("receipt rejects quantity above order even on direct form submit",async()=>{
 const {f}=setup(Receipt,async()=>response(form("goods_receipt")));const send=await screen.findByRole("button",{name:"Kirim Data Penerimaan"});fireEvent.change(screen.getByRole("spinbutton"),{target:{value:"4"}});fireEvent.submit(send.closest("form")!);await screen.findByText("Jumlah penerimaan tidak valid.");expect(posts(f)).toHaveLength(0);
});
it("invoice refuses receipt-type token",async()=>{
 const {f}=setup(VendorInvoice,async()=>response(form("goods_receipt")));await screen.findByText("Identitas atau status formulir tidak sesuai.");expect(screen.queryByRole("button",{name:"Kirim Invoice"})).toBeNull();expect(posts(f)).toHaveLength(0);
});
it("vendor invoice sends exact reference, amount and account to correct token",async()=>{
 const {f}=setup(VendorInvoice,async(_,o)=>o?.method==="POST"?response({success:true}):response(form("vendor_invoice")));
 const send=await screen.findByRole("button",{name:"Kirim Invoice"});fireEvent.change(screen.getByPlaceholderText("INV-XXXXXX"),{target:{value:"INV-QA"}});fireEvent.change(screen.getByPlaceholderText("1234567890"),{target:{value:"0000000000"}});fireEvent.click(send);
 await screen.findByText("Invoice Terkirim!");expect(posts(f)[0][0]).toBe("/api/purchase-mini/token-A");expect(JSON.parse(posts(f)[0][1].body)).toMatchObject({vendorInvoiceRef:"INV-QA",invoiceAmount:100,bankAccount:"0000000000"});
});
it("purchase request sends selected item to purchase request token",async()=>{
 const {f}=setup(PurchaseRequest,async(_,o)=>o?.method==="POST"?response({success:true}):response(form("purchase_request")));
 const send=await screen.findByRole("button",{name:"Kirim Permintaan Pembelian"});fireEvent.change(screen.getByPlaceholderText("Nama barang / layanan"),{target:{value:"Fixture request"}});fireEvent.click(send);await screen.findByText("Permintaan Terkirim!");expect(JSON.parse(posts(f)[0][1].body).items[0]).toMatchObject({name:"Fixture request",qty:"1"});
});
const data=(token=state.token)=>({token,orderNumber:"ORDER-"+token,customerName:"Fixture",shipmentType:"air",origin:"A",destination:"B",alreadySubmitted:false,missingFields:["shipperName"],fields:[{key:"shipperName",label:"Shipper",required:true,missing:true,value:null}]});
it("customer data rejects whitespace and posts correct fields",async()=>{
 const {f}=setup(CustomerData,async(_,o)=>o?.method==="POST"?response({ok:true}):response(data()));const send=await screen.findByRole("button",{name:"Kirim Data"});
 fireEvent.change(screen.getByRole("textbox"),{target:{value:"   "}});fireEvent.click(send);await screen.findByText(/Harap isi field wajib/);expect(posts(f)).toHaveLength(0);
 fireEvent.change(screen.getByRole("textbox"),{target:{value:"Fixture shipper"}});fireEvent.click(send);await screen.findByText("Data Sudah Diterima");expect(JSON.parse(posts(f)[0][1].body)).toEqual({fieldValues:{shipperName:"Fixture shipper"}});
});
it("token change resets customer data instead of reusing prior data",async()=>{
 const {f,rerender}=setup(CustomerData,async(url)=>response(data(url.endsWith("token-A")?"token-A":"token-B")));await screen.findByText("ORDER-token-A");fireEvent.change(screen.getByRole("textbox"),{target:{value:"Old data"}});state.token="token-B";rerender();await screen.findByText("ORDER-token-B");expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("");expect(posts(f)).toHaveLength(0);
});
it("token change does not carry old purchase receipt form",async()=>{
 const {f,rerender}=setup(Receipt,async(url)=>url.endsWith("token-A")?response(form("goods_receipt","token-A")):response({error:"Expired"},410));await screen.findByText("PO: PO-token-A");state.token="token-B";rerender();await screen.findByText("Expired");expect(screen.queryByText("PO: PO-token-A")).toBeNull();expect(posts(f)).toHaveLength(0);
});
const request=(n:string)=>({requestNumber:n,tradeType:"import",status:"submitted",createdAt:"2026-01-01",items:[{id:1,title:"Fixture customs",status:"pending"}],documents:[{id:1,documentType:"invoice",verificationStatus:"pending"}]});
it("tracking shows actual reference and items; switch to denied reference hides prior record",async()=>{
 const {rerender}=setup(Track,async(url)=>url.endsWith("REQ-A")?response(request("REQ-A")):response({error:"Request tidak ditemukan."},404));await screen.findByText("REQ-A");expect(screen.getByText("Fixture customs")).toBeTruthy();state.search="number=REQ-B";rerender();await screen.findByText("Request tidak ditemukan.");expect(screen.queryByText("REQ-A")).toBeNull();
});
it("tracking rejects mismatched response reference",async()=>{
 setup(Track,async()=>response(request("REQ-B")));await screen.findByText("Referensi request tidak sesuai.");expect(screen.queryByText("REQ-B")).toBeNull();
});
it("tracking redirects unauthenticated visitor without API request",async()=>{
 state.auth=false;const {f}=setup(Track,async()=>response({}));await waitFor(()=>expect(state.navigate).toHaveBeenCalled());expect(f).not.toHaveBeenCalled();
});
