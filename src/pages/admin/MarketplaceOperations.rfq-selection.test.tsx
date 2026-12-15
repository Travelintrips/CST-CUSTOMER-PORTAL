import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarketplaceOperationsTab } from "./MarketplaceOperations";

vi.mock("@/lib/auth", () => ({ getAuthHeaders: () => ({}) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: () => {} }) }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200 });
const rfq = (rfqId: number, rfqNumber: string) => ({
  rfqId, rfqNumber, rfqStatus: "quoting", approvalStatus: "approved",
  createdAt: "2026-12-01T00:00:00Z",
});
const quote = (id: number, vendorName: string) => ({ id, vendorName, status: "submitted" });
const detail = (rfqId: number, id: number, vendorName: string) => ({
  ...quote(id, vendorName), rfqId, negotiatedNotes: `QA-notes-${id}`,
  lines: [{ rfqLineId: id, itemName: `QA-product-${id}`, offeredQty: 1, vendorUnitPrice: 100, dealUnitPrice: 120 }],
});
const listPath = (id: number) => `/api/mkt/admin/rfqs/${id}/vendor-quotes`;
const quotePath = (rfqId: number, id: number) => `/api/mkt/admin/rfqs/${rfqId}/quotes/${id}/deal-price`;

function mount(routes: Record<string, () => Response | Promise<Response>>, purchaseOrders: unknown[] = []) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/mkt/admin/rfqs") return ok([rfq(1, "QA-RFQ-A"), rfq(2, "QA-RFQ-B")]);
    if (path === "/api/mkt/admin/purchase-orders?limit=200") return ok(purchaseOrders);
    if (path === "/api/mkt/admin/notification-queue/stats") return ok({ configured: true, workerEnabled: false });
    if (routes[path]) return routes[path]();
    throw new Error("Unexpected request: " + path);
  }));
  render(<MarketplaceOperationsTab />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Admin Marketplace RFQ and quotation selection isolation", () => {
  it("renders RFQ approval and related PO status badges without nesting block elements inside paragraphs", async () => {
    mount({ [listPath(1)]: () => ok([]) }, [{
      id: 31, rfqId: 1, poNumber: "QA-PO-31", status: "issued",
      grandTotal: 120, currency: "IDR", createdAt: "2026-12-01T00:00:00Z",
    }]);
    const rfqButton = await screen.findByRole("button", { name: /QA-RFQ-A/ });
    const approval = within(rfqButton).getByText("approved", { exact: true });
    fireEvent.click(rfqButton);
    await screen.findByText("Belum ada quote vendor.");
    const poStatus = screen.getByText("Status:", { exact: true }).parentElement;
    expect(poStatus?.textContent).toContain("issued");
    expect(approval.closest("p")).toBeNull();
    expect(poStatus?.tagName).toBe("DIV");
  });

  it("clears the previous RFQ quote, notes, and vendor-ID draft before the new RFQ is ready", async () => {
    const second = deferred<Response>();
    mount({
      [listPath(1)]: () => ok([quote(11, "QA-VENDOR-A")]),
      [quotePath(1, 11)]: () => ok(detail(1, 11, "QA-VENDOR-A")),
      [listPath(2)]: () => second.promise,
    });
    fireEvent.click(await screen.findByRole("button", { name: /QA-RFQ-A/ }));
    fireEvent.change(await screen.findByPlaceholderText("Vendor ID, pisahkan koma"), { target: { value: "11" } });
    fireEvent.click(await screen.findByRole("button", { name: /QA-VENDOR-A/ }));
    expect(await screen.findByDisplayValue("QA-notes-11")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Simpan deal price/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /QA-RFQ-B/ }));
    expect(screen.getByRole("status").textContent).toContain("Memuat daftar quotation");
    expect(screen.queryByRole("button", { name: /QA-VENDOR-A/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Simpan deal price/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Kirim ke customer/ })).toBeNull();

    await act(async () => { second.resolve(ok([quote(22, "QA-VENDOR-B")])); });
    expect(await screen.findByRole("button", { name: /QA-VENDOR-B/ })).toBeTruthy();
    expect((screen.getByPlaceholderText("Vendor ID, pisahkan koma") as HTMLInputElement).value).toBe("");
    expect(screen.queryByDisplayValue("QA-notes-11")).toBeNull();
  });

  it("ignores a late RFQ quotation list from a previous selection", async () => {
    const first = deferred<Response>();
    mount({
      [listPath(1)]: () => first.promise,
      [listPath(2)]: () => ok([quote(22, "QA-VENDOR-B")]),
    });
    fireEvent.click(await screen.findByRole("button", { name: /QA-RFQ-A/ }));
    fireEvent.click(screen.getByRole("button", { name: /QA-RFQ-B/ }));
    expect(await screen.findByRole("button", { name: /QA-VENDOR-B/ })).toBeTruthy();
    await act(async () => { first.resolve(ok([quote(11, "QA-VENDOR-A")])); });
    expect(screen.queryByRole("button", { name: /QA-VENDOR-A/ })).toBeNull();
    expect(screen.getByRole("button", { name: /QA-VENDOR-B/ })).toBeTruthy();
  });

  it("ignores a late quote response when a different quotation in the same RFQ is selected", async () => {
    const first = deferred<Response>();
    mount({
      [listPath(1)]: () => ok([quote(11, "QA-VENDOR-A"), quote(12, "QA-VENDOR-B")]),
      [quotePath(1, 11)]: () => first.promise,
      [quotePath(1, 12)]: () => ok(detail(1, 12, "QA-VENDOR-B")),
    });
    fireEvent.click(await screen.findByRole("button", { name: /QA-RFQ-A/ }));
    fireEvent.click(await screen.findByRole("button", { name: /QA-VENDOR-A/ }));
    fireEvent.click(screen.getByRole("button", { name: /QA-VENDOR-B/ }));
    expect(await screen.findByDisplayValue("QA-notes-12")).toBeTruthy();
    await act(async () => { first.resolve(ok(detail(1, 11, "QA-VENDOR-A"))); });
    expect(screen.queryByDisplayValue("QA-notes-11")).toBeNull();
    expect(screen.getByDisplayValue("QA-notes-12")).toBeTruthy();
  });

  it("fails closed when a quotation response belongs to a different RFQ, then allows retry", async () => {
    let attempts = 0;
    mount({
      [listPath(2)]: () => ok([quote(22, "QA-VENDOR-B")]),
      [quotePath(2, 22)]: () => ok(detail(++attempts === 1 ? 1 : 2, 22, "QA-VENDOR-B")),
    });
    fireEvent.click(await screen.findByRole("button", { name: /QA-RFQ-B/ }));
    fireEvent.click(await screen.findByRole("button", { name: /QA-VENDOR-B/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("Detail quotation gagal dimuat");
    expect(screen.queryByRole("button", { name: /Simpan deal price/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Kirim ke customer/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /QA-VENDOR-B/ }));
    expect(await screen.findByDisplayValue("QA-notes-22")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Simpan deal price/ })).toBeTruthy();
  });

  it("discards a pending quotation response when the RFQ is changed", async () => {
    const first = deferred<Response>();
    mount({
      [listPath(1)]: () => ok([quote(11, "QA-VENDOR-A")]),
      [quotePath(1, 11)]: () => first.promise,
      [listPath(2)]: () => ok([quote(22, "QA-VENDOR-B")]),
    });
    fireEvent.click(await screen.findByRole("button", { name: /QA-RFQ-A/ }));
    fireEvent.click(await screen.findByRole("button", { name: /QA-VENDOR-A/ }));
    fireEvent.click(screen.getByRole("button", { name: /QA-RFQ-B/ }));
    expect(await screen.findByRole("button", { name: /QA-VENDOR-B/ })).toBeTruthy();
    await act(async () => { first.resolve(ok(detail(1, 11, "QA-VENDOR-A"))); });
    expect(screen.queryByDisplayValue("QA-notes-11")).toBeNull();
    expect(screen.queryByRole("button", { name: /Kirim ke customer/ })).toBeNull();
  });
});
