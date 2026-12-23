import React from "react";
import {afterEach,expect,it,vi} from "vitest";
import {cleanup,fireEvent,render,screen,waitFor,act,within} from "@testing-library/react";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import PendingApprovals from "./pages/mkt-pending-approvals";
const mocks=vi.hoisted(()=>({navigate:vi.fn(),toast:vi.fn(),logout:vi.fn()}));
vi.mock("wouter",()=>({useLocation:()=>["/marketplace/pending-approvals",mocks.navigate]}));
vi.mock("@/lib/auth",()=>({isAuthenticated:()=>true,removeAuthToken:mocks.logout}));
vi.mock("@/hooks/use-toast",()=>({useToast:()=>({toast:mocks.toast})}));
vi.mock("@/i18n/LanguageContext",()=>({useLanguage:()=>({locale:"id-ID",t:(key:string)=>key})}));
const row={rfqId:71,rfqNumber:"RFQ-049",rfqStatus:"draft",approvalStatus:"pending",buyerName:"Synthetic requester",buyerCompany:"Fixture",createdAt:"2026-12-22T00:00:00Z",pendingApproval:{id:81,approverLevel:1,status:"pending",requestedAt:"2026-12-22T00:00:00Z"}};
const reply=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json"}});
const list=(rows:unknown[])=>reply({ok:true,data:rows,count:rows.length});
function setup(fetcher: (url:string,o?:RequestInit)=>Promise<Response>){
 const fn=vi.fn(fetcher);vi.stubGlobal("fetch",fn);
 const qc=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0},mutations:{retry:false}}});
 render(<QueryClientProvider client={qc}><PendingApprovals/></QueryClientProvider>);return {fn,qc};
}
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.clearAllMocks();});
async function openApproval(){
 await screen.findByText("RFQ-049");
 const button=screen.getByRole("button",{name:"pendingApprovals.approveBtn"});
 await waitFor(()=>expect((button as HTMLButtonElement).disabled).toBe(false));
 fireEvent.click(button);
 return await screen.findByRole("button",{name:"pendingApprovals.confirmApproveBtn"});
}
it("finance approver approves the exact displayed pending approval",async()=>{
 let complete=false; const {fn}=setup(async(_url,o)=>o?.method==="POST"?(complete=true,reply({ok:true})):list(complete?[]:[row]));
 fireEvent.click(await openApproval());
 await screen.findByText("pendingApprovals.emptyTitle");
 const posts=fn.mock.calls.filter(([,o])=>o?.method==="POST");expect(posts).toHaveLength(1);
 expect(posts[0][0]).toBe("/api/mkt/portal/rfqs/71/approve");expect(JSON.parse(String(posts[0][1]?.body))).toEqual({expectedApprovalId:81});
});
it("finance approver rejects only with a reason and the displayed approval ID",async()=>{
 let complete=false; const {fn}=setup(async(_url,o)=>o?.method==="POST"?(complete=true,reply({ok:true})):list(complete?[]:[row]));
 await screen.findByText("RFQ-049");fireEvent.click(screen.getByRole("button",{name:"pendingApprovals.rejectBtn"}));
 const dlg=await screen.findByRole("dialog");const confirm=within(dlg).getByRole("button",{name:"pendingApprovals.rejectDialogTitle"});
 expect((confirm as HTMLButtonElement).disabled).toBe(true);
 fireEvent.change(within(dlg).getByRole("textbox"),{target:{value:"Synthetic reason"}});
 fireEvent.click(confirm);await screen.findByText("pendingApprovals.emptyTitle");
 const post=fn.mock.calls.find(([,o])=>o?.method==="POST");expect(post?.[0]).toBe("/api/mkt/portal/rfqs/71/reject");expect(JSON.parse(String(post?.[1]?.body))).toEqual({notes:"Synthetic reason",expectedApprovalId:81});
});
it("locks a dialog when the pending approval record changes during refresh",async()=>{
 let replacement=false;const {fn,qc}=setup(async()=>list([replacement?{...row,pendingApproval:{...row.pendingApproval,id:82}}:row]));
 const confirm=await openApproval();replacement=true;await act(async()=>{await qc.invalidateQueries({queryKey:["mkt-pending-approvals"]});});
 await waitFor(()=>expect((confirm as HTMLButtonElement).disabled).toBe(true));fireEvent.click(confirm);expect(fn.mock.calls.some(([,o])=>o?.method==="POST")).toBe(false);
});
it("hides stale approval data and blocks an open dialog on failed refresh",async()=>{
 let failed=false;const {fn,qc}=setup(async()=>failed?reply({error:"denied"},403):list([row]));
 const confirm=await openApproval();failed=true;await act(async()=>{await qc.invalidateQueries({queryKey:["mkt-pending-approvals"]});});
 expect(await screen.findByRole("alert",{hidden:true})).toBeTruthy();
 expect((confirm as HTMLButtonElement).disabled).toBe(true);fireEvent.click(confirm);expect(fn.mock.calls.some(([,o])=>o?.method==="POST")).toBe(false);
 failed=false;fireEvent.click(screen.getByRole("button",{name:"pendingApprovals.cancelBtn"}));fireEvent.click(screen.getByRole("button",{name:"Coba lagi"}));await screen.findByText("RFQ-049");
});
it("requester with no approval entitlement receives no decision controls",async()=>{
 const {fn}=setup(async()=>list([]));await screen.findByText("pendingApprovals.emptyTitle");expect(screen.queryByRole("button",{name:"pendingApprovals.approveBtn"})).toBeNull();expect(fn.mock.calls.every(([,o])=>o?.method!=="POST")).toBe(true);
});
it("expired session redirects to login without showing approval controls",async()=>{
 const {fn}=setup(async()=>reply({error:"expired"},401));await waitFor(()=>expect(mocks.navigate).toHaveBeenCalledWith("/login"));expect(screen.queryByRole("button",{name:"pendingApprovals.approveBtn"})).toBeNull();expect(fn.mock.calls.every(([,o])=>o?.method!=="POST")).toBe(true);
});
