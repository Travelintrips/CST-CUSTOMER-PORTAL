import React from "react";
import {afterEach,describe,expect,it,vi} from "vitest";
import {render,screen,fireEvent,waitFor,cleanup,within,act} from "@testing-library/react";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import PortalInvoice from "./pages/portal-invoice";

const router=vi.hoisted(()=>({setLocation:vi.fn()}));
vi.mock("wouter",()=>({useLocation:()=>["/portal-invoice",router.setLocation],useSearch:()=>"",Link:({children}:{children:React.ReactNode})=>children}));
vi.mock("@/lib/auth",()=>({isAuthenticated:()=>true}));
vi.mock("@/i18n/LanguageContext",()=>({useLanguage:()=>({locale:"id-ID",t:(key:string)=>key})}));
const invoice={id:103,invoiceNumber:"INV-CP019D",amount:100,amountPaid:50,creditNoteAmount:20,netInvoiceAmount:80,outstanding:30,status:"partial",paymentStatus:"partial",invoiceStatus:"invoiced",dueDate:null,createdAt:"2026-12-21T00:00:00Z"};
const detail={...invoice,payments:[{id:405,amount:100,status:"paid",refundedAmount:50,refundStatus:"partially_refunded",providerMerchantTradeNo:"fixture-manual-ref",paymentMethod:"portal_manual",createdAt:invoice.createdAt}]};
const response=(data:unknown,ok=true)=>({ok,json:async()=>data} as Response);
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.clearAllMocks();});
function mount(){const qc=new QueryClient({defaultOptions:{queries:{retry:false}}});render(<QueryClientProvider client={qc}><PortalInvoice/></QueryClientProvider>);}
describe("CP019D Customer Portal invoice acceptance (synthetic DOM)",()=>{
  it("renders actual net credit note, partial refund, reference, outstanding and stable retry key",async()=>{
    const keys:string[]=[];
    const fetcher=vi.fn(async(url:string,opts?:RequestInit)=>{
      if(opts?.method==="POST"){
        keys.push((opts.headers as Record<string,string>)["Idempotency-Key"]);
        if(keys.length===1)throw Error("Fixture network failure");
        return response({payment:{id:407}});
      }
      return response(url.endsWith("/103")?detail:[invoice]);
    });
    vi.stubGlobal("fetch",fetcher);
    mount();
    fireEvent.click(await screen.findByRole("button",{name:"Lihat detail"}));
    expect(await screen.findByText(/Credit note:/)).toBeTruthy();
    expect(screen.getByText(/Total bersih:/)).toBeTruthy();
    expect(screen.getByText(/Refund parsial/)).toBeTruthy();
    expect(screen.getByText(/Refund: Rp/)).toBeTruthy();
    expect(screen.getByText(/fixture-manual-ref/)).toBeTruthy();
    expect(screen.getByText("Sisa pembayaran").parentElement?.textContent).toContain("30");
    fireEvent.click(screen.getByRole("button",{name:"Ajukan pembayaran"}));
    expect(await screen.findByText("Fixture network failure")).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"Ajukan pembayaran"}));
    expect(await screen.findByText(/Payment berhasil dibuat/)).toBeTruthy();
    await waitFor(()=>expect(keys.length).toBe(2));
    expect(keys[0]).toBe(keys[1]);
  });
  it("CP043 discards stale detail, rejects wrong invoice identity, blocks payment on reconciliation HOLD",async()=>{
    const other={...invoice,id:104,invoiceNumber:"INV-CP043-OTHER",reconciliationRequired:true};
    let resolveOld!:(v:Response)=>void;
    const old=new Promise<Response>(r=>{resolveOld=r;});
    let wrong=false;
    const fetcher=vi.fn(async(url:string,opts?:RequestInit)=>{
      if(opts?.method==="POST")throw Error("Unexpected payment");
      if(url.endsWith("/103"))return old;
      if(url.endsWith("/104"))return response(wrong?detail:{...other,payments:[]});
      return response([invoice,other]);
    });
    vi.stubGlobal("fetch",fetcher);mount();
    const buttons=await screen.findAllByRole("button",{name:"Lihat detail"});
    fireEvent.click(buttons[0]);fireEvent.click(buttons[1]);
    expect(await screen.findByText("Perlu rekonsiliasi Finance; pembayaran dikunci.")).toBeTruthy();
    expect(screen.queryByRole("button",{name:"Ajukan pembayaran"})).toBeNull();
    await act(async()=>resolveOld(response(detail)));
    expect(within(screen.getByRole("heading",{name:"INV-CP043-OTHER"}).closest("section")!).queryByText(/fixture-manual-ref/)).toBeNull();
    expect(screen.queryByRole("heading",{name:"INV-CP019D"})).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"Tutup"}));
    wrong=true;fireEvent.click(screen.getAllByRole("button",{name:"Lihat detail"})[1]);
    expect(await screen.findByText("Detail invoice tidak sesuai dengan invoice yang dipilih.")).toBeTruthy();
    expect(screen.queryByRole("button",{name:"Ajukan pembayaran"})).toBeNull();
    expect(fetcher.mock.calls.filter(([,o])=>o?.method==="POST")).toHaveLength(0);
  });
  it("does not offer a payment on a fully credited/settled invoice",async()=>{
    const settled={...invoice,creditNoteAmount:50,netInvoiceAmount:50,amountPaid:50,outstanding:0,status:"paid",paymentStatus:"paid"};
    vi.stubGlobal("fetch",vi.fn(async(url:string)=>response(url.endsWith("/103")?{...detail,...settled}:[settled])));
    mount();
    fireEvent.click(await screen.findByRole("button",{name:"Lihat detail"}));
    expect(await screen.findByText(/Total bersih:/)).toBeTruthy();
    expect(screen.queryByRole("button",{name:"Ajukan pembayaran"})).toBeNull();
  });
  it("shows a cancelled invoice without a payment action",async()=>{
    const cancelled={...invoice,status:"cancelled",paymentStatus:"unpaid",outstanding:0,amountPaid:0,creditNoteAmount:0};
    vi.stubGlobal("fetch",vi.fn(async(url:string)=>response(url.endsWith("/103")?{...detail,...cancelled,payments:[]}:[cancelled])));
    mount();fireEvent.click(await screen.findByRole("button",{name:"Lihat detail"}));
    expect(await screen.findByText("Sisa pembayaran")).toBeTruthy();
    expect(screen.getAllByText("Dibatalkan").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button",{name:"Ajukan pembayaran"})).toBeNull();
  });
});
