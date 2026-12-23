import React from "react";
import {afterEach,expect,it,vi} from "vitest";
import {cleanup,fireEvent,render,screen,waitFor} from "@testing-library/react";
import {CustomerBillingTab} from "./pages/admin/CustomerBillingTab";
vi.mock("@/lib/auth",()=>({getAuthHeaders:()=>({})}));
const date="2026-12-22T00:00:00Z";
const invoice={id:103,invoiceNumber:"INV-049",documentNumber:"DOC-049",customerName:"Fixture",amount:100,amountPaid:0,outstanding:100,status:"unpaid",invoiceStatus:"invoiced",paymentStatus:"unpaid",documentStatus:"confirmed",createdAt:date};
const payment={id:104,refId:103,refDocNumber:"DOC-049",invoiceNumber:"PAY-049",amount:30,status:"pending",paymentMethod:"portal_manual",provider:"paylabs",providerMerchantTradeNo:"fixture-key",providerOrderId:"portal-103-fixture-key",paymentUrl:null,createdAt:date};
const reply=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json"}});
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it("admin confirms only matching pending manual payment and renders updated ledger",async()=>{
 let paid=false;const fetcher=vi.fn(async(url:string,o?:RequestInit)=>o?.method==="POST"?(paid=true,reply({ok:true})):url.endsWith("/invoices")?reply({items:[paid?{...invoice,outstanding:70,amountPaid:30,paymentStatus:"partial"}:invoice]}):reply({items:[paid?{...payment,status:"paid"}:payment,{...payment,id:105,invoiceNumber:"GATEWAY-049",paymentUrl:"https://example.invalid/pay",paymentMethod:"qris"}]}));
 vi.stubGlobal("fetch",fetcher);render(<CustomerBillingTab/>);
 const button=await screen.findByRole("button",{name:"Konfirmasi manual"});expect(screen.getAllByRole("button",{name:"Konfirmasi manual"})).toHaveLength(1);
 fireEvent.click(button);await waitFor(()=>expect(screen.queryByRole("button",{name:"Konfirmasi manual"})).toBeNull());
 expect(fetcher.mock.calls.filter(([,o])=>o?.method==="POST").map(([url,o])=>[url,JSON.parse(String(o?.body))])).toEqual([["/api/portal/admin/payments/104/status",{status:"paid"}]]);
});
it("failed admin invoice refresh hides stale balances and disables decision paths",async()=>{
 let fail=false;const fetcher=vi.fn(async(url:string)=>url.endsWith("/invoices")?(fail?reply({message:"unavailable"},503):reply({items:[invoice]})):reply({items:[payment]}));
 vi.stubGlobal("fetch",fetcher);render(<CustomerBillingTab/>);await screen.findByRole("button",{name:"Konfirmasi manual"});
 fail=true;fireEvent.click(screen.getByRole("button",{name:"Refresh"}));await screen.findByRole("alert");expect(screen.queryByText("INV-049")).toBeNull();expect(screen.queryByRole("button",{name:"Konfirmasi manual"})).toBeNull();expect(screen.queryByText("Belum ada payment customer.")).toBeNull();
 fail=false;fireEvent.click(screen.getByRole("button",{name:"Refresh"}));await screen.findByRole("button",{name:"Konfirmasi manual"});
});
it("admin can issue only a confirmed order and cannot confirm payment for an unissued invoice",async()=>{
 let issued=false;const fetcher=vi.fn(async(url:string,o?:RequestInit)=>o?.method==="POST"?(issued=true,reply({ok:true})):url.endsWith("/attestation-config")?reply({required:false}):url.endsWith("/invoices")?reply({items:[{...invoice,invoiceStatus:issued?"invoiced":"to_invoice"},{...invoice,id:109,invoiceNumber:"CANCELLED-049",invoiceStatus:"to_invoice",documentStatus:"cancelled"}]}):reply({items:[payment]}));
 vi.stubGlobal("fetch",fetcher);render(<CustomerBillingTab/>);
 const button=await screen.findByRole("button",{name:"Terbitkan invoice"});expect(screen.queryByRole("button",{name:"Konfirmasi manual"})).toBeNull();expect(screen.getAllByRole("button",{name:"Terbitkan invoice"})).toHaveLength(1);
 fireEvent.click(button);await screen.findByRole("button",{name:"Konfirmasi manual"});expect(fetcher.mock.calls.filter(([,o])=>o?.method==="POST").map(([url])=>url)).toEqual(["/api/portal/admin/invoices/103/action"]);
});
