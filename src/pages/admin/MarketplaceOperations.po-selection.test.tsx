import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarketplaceOperationsTab } from "./MarketplaceOperations";

vi.mock("@/lib/auth", () => ({ getAuthHeaders: () => ({}) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: () => {} }) }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function ok(data: unknown) {
  return new Response(JSON.stringify({ ok: true, data }), { status: 200 });
}

const po = (id: number, poNumber: string) => ({
  id, poNumber, rfqId: id, status: "completed", grandTotal: 100000,
  currency: "IDR", confirmedAt: "2026-12-01T00:00:00Z", createdAt: "2026-12-01T00:00:00Z",
});

const payment = (poId: number, withProof = false) => ({
  poId, paymentTermCode: "net_7", paymentTerms: "NET 7", amount: 100000,
  paymentStatus: withProof ? "proof_submitted" : "unpaid",
  currency: "IDR", paidAmount: 0, remainingAmount: 100000,
  proofAvailable: withProof, proofUrl: withProof ? "/qa-proof-a.png" : null,
  proofMimeType: withProof ? "image/png" : null, proofLocked: withProof,
});

function mount(routes: Record<string, () => Promise<Response> | Response>) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/mkt/admin/rfqs") return ok([]);
    if (path === "/api/mkt/admin/purchase-orders?limit=200") return ok([po(1, "QA-PO-A"), po(2, "QA-PO-B")]);
    if (path === "/api/mkt/admin/notification-queue/stats") return ok({ configured: true, workerEnabled: false });
    if (routes[path]) return routes[path]();
    throw new Error("Unexpected request: " + path);
  }));
  render(<MarketplaceOperationsTab />);
}

const shipmentsPath = (id: number) => `/api/mkt/admin/purchase-orders/${id}/shipments`;
const paymentPath = (id: number) => `/api/mkt/admin/purchase-orders/${id}/payment`;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Admin Marketplace PO selection isolation", () => {
  it("hides the previous PO proof, approval action and shipment while another PO is loading", async () => {
    const second = deferred<Response>();
    mount({
      [shipmentsPath(1)]: () => ok([{ id: 11, poId: 1, shipmentNumber: "QA-SHIP-A", shipmentStatus: "delivered" }]),
      "/api/mkt/admin/shipments/11": () => ok({ items: [] }),
      [paymentPath(1)]: () => ok(payment(1, true)),
      [shipmentsPath(2)]: () => ok([]),
      [paymentPath(2)]: () => second.promise,
    });

    fireEvent.click(await screen.findByRole("button", { name: /QA-PO-A/ }));
    expect(await screen.findByRole("button", { name: "Setujui Pembayaran" })).toBeTruthy();
    expect(screen.getByAltText("Bukti pembayaran customer")).toBeTruthy();
    expect(screen.getByText("QA-SHIP-A")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /QA-PO-B/ }));
    expect(screen.getByRole("status").textContent).toContain("Memuat detail PO");
    expect(screen.queryByRole("button", { name: "Setujui Pembayaran" })).toBeNull();
    expect(screen.queryByAltText("Bukti pembayaran customer")).toBeNull();
    expect(screen.queryByText("QA-SHIP-A")).toBeNull();

    await act(async () => { second.resolve(ok(payment(2))); });
    expect(await screen.findByText("Pembayaran customer")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Setujui Pembayaran" })).toBeNull();
  });

  it("ignores a late payment response for an earlier selection", async () => {
    const first = deferred<Response>();
    mount({
      [shipmentsPath(1)]: () => ok([]),
      [paymentPath(1)]: () => first.promise,
      [shipmentsPath(2)]: () => ok([]),
      [paymentPath(2)]: () => ok(payment(2)),
    });

    fireEvent.click(await screen.findByRole("button", { name: /QA-PO-A/ }));
    fireEvent.click(screen.getByRole("button", { name: /QA-PO-B/ }));
    expect(await screen.findByText("Pembayaran customer")).toBeTruthy();
    await act(async () => { first.resolve(ok(payment(1, true))); });
    expect(screen.queryByAltText("Bukti pembayaran customer")).toBeNull();
    expect(screen.queryByRole("button", { name: "Setujui Pembayaran" })).toBeNull();
  });

  it("fails closed for a mismatched PO response and reloads only the selected PO", async () => {
    let attempts = 0;
    mount({
      [shipmentsPath(2)]: () => ok([]),
      [paymentPath(2)]: () => ok(++attempts === 1 ? payment(1, true) : payment(2)),
    });

    fireEvent.click(await screen.findByRole("button", { name: /QA-PO-B/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("Aksi transaksi dinonaktifkan");
    expect(screen.queryByAltText("Bukti pembayaran customer")).toBeNull();
    expect(screen.queryByRole("button", { name: "Setujui Pembayaran" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Muat ulang detail PO" }));
    expect(await screen.findByText("Pembayaran customer")).toBeTruthy();
    expect(attempts).toBe(2);
  });
});
