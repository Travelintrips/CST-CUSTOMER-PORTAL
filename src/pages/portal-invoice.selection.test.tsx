import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import PortalInvoice from "./portal-invoice";

const nav = vi.hoisted(() => ({ search: "", go: vi.fn() }));
vi.mock("@/lib/auth", () => ({ isAuthenticated: () => true }));
vi.mock("@/i18n/LanguageContext", () => ({
  useLanguage: () => ({ t: (key: string, fallback?: string) => fallback ?? key, locale: "id-ID" }),
}));
vi.mock("wouter", () => ({
  useSearch: () => nav.search,
  useLocation: () => ["/portal-invoice", nav.go],
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));

const row = (id: number) => ({
  id, invoiceNumber: id === 1 ? "QA-INV-A" : "QA-INV-B",
  amount: 1000, outstanding: 1000, amountPaid: 0, status: "unpaid",
  invoiceStatus: "invoiced", createdAt: "2026-12-01T00:00:00Z", dueDate: null,
});
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const failed = () => new Response(JSON.stringify({ message: "Layanan tidak tersedia" }), { status: 503 });
const listPath = "/api/portal/me/invoices";
const detailPath = (id: number) => listPath + "/" + id;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
let client: QueryClient | undefined;
function mount(handler: (path: string, init?: RequestInit) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init));
  vi.stubGlobal("fetch", fetchMock);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(<QueryClientProvider client={client}><PortalInvoice /></QueryClientProvider>);
  return fetchMock;
}
async function choose(index: number) {
  const buttons = await screen.findAllByRole("button", { name: "Lihat detail" });
  fireEvent.click(buttons[index]);
}
afterEach(() => {
  cleanup();
  client?.clear();
  vi.unstubAllGlobals();
  nav.search = "";
  nav.go.mockReset();
});

describe("Customer invoice list and detail safety", () => {
  it("hides the previous invoice and its payment action while a new detail is loading", async () => {
    const next = deferred<Response>();
    mount(path => {
      if (path === listPath) return ok([row(1), row(2)]);
      if (path === detailPath(1)) return ok(row(1));
      if (path === detailPath(2)) return next.promise;
      throw new Error("Unexpected request " + path);
    });
    await choose(0);
    expect(await screen.findByRole("heading", { name: "QA-INV-A" })).toBeTruthy();
    await choose(1);
    expect(screen.queryByRole("heading", { name: "QA-INV-A" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Ajukan pembayaran" })).toBeNull();
    await act(async () => { next.resolve(failed()); });
    expect(await screen.findByText("Layanan tidak tersedia")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ajukan pembayaran" })).toBeNull();
  });

  it("does not replace the current invoice with a late response", async () => {
    const first = deferred<Response>();
    mount(path => {
      if (path === listPath) return ok([row(1), row(2)]);
      if (path === detailPath(1)) return first.promise;
      if (path === detailPath(2)) return ok(row(2));
      throw new Error("Unexpected request " + path);
    });
    await choose(0);
    fireEvent.click(screen.getByRole("button", { name: "Lihat detail" }));
    expect(await screen.findByRole("heading", { name: "QA-INV-B" })).toBeTruthy();
    await act(async () => { first.resolve(ok(row(1))); });
    expect(screen.queryByRole("heading", { name: "QA-INV-A" })).toBeNull();
    expect(screen.getByRole("heading", { name: "QA-INV-B" })).toBeTruthy();
  });

  it("shows a failed list request as an error and lets the customer retry", async () => {
    let attempts = 0;
    mount(path => {
      if (path !== listPath) throw new Error("Unexpected request " + path);
      return ++attempts === 1 ? failed() : ok([row(1)]);
    });
    expect(await screen.findByText("Daftar invoice gagal dimuat. Coba lagi.")).toBeTruthy();
    expect(screen.queryByText("portalInvoice.emptyTitle")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Muat ulang daftar invoice" }));
    expect(await screen.findByText("QA-INV-A")).toBeTruthy();
    expect(attempts).toBe(2);
  });

  it("rejects a detail response with the wrong invoice identity", async () => {
    mount(path => {
      if (path === listPath) return ok([row(1), row(2)]);
      if (path === detailPath(1)) return ok(row(2));
      throw new Error("Unexpected request " + path);
    });
    await choose(0);
    expect(await screen.findByText("Detail invoice tidak sesuai dengan invoice yang dipilih.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ajukan pembayaran" })).toBeNull();
  });

  it("handles a deep link once and does not reopen it after manual selection", async () => {
    nav.search = "invoice=1";
    const fetchMock = mount(path => {
      if (path === listPath) return ok([row(1), row(2)]);
      if (path === detailPath(1)) return failed();
      if (path === detailPath(2)) return ok(row(2));
      throw new Error("Unexpected request " + path);
    });
    expect(await screen.findByText("Layanan tidak tersedia")).toBeTruthy();
    await choose(1);
    expect(await screen.findByRole("heading", { name: "QA-INV-B" })).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([path]) => String(path) === detailPath(1))).toHaveLength(1);
  });

  it("keeps the selected invoice locked while the existing payment request is pending", async () => {
    const submit = deferred<Response>();
    const fetchMock = mount(path => {
      if (path === listPath) return ok([row(1), row(2)]);
      if (path === detailPath(1)) return ok(row(1));
      if (path === detailPath(1) + "/payments") return submit.promise;
      throw new Error("Unexpected request " + path);
    });
    await choose(0);
    fireEvent.click(await screen.findByRole("button", { name: "Ajukan pembayaran" }));
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: "Lihat detail" }).every(button => (button as HTMLButtonElement).disabled)).toBe(true);
      expect((screen.getByRole("button", { name: "Tutup" }) as HTMLButtonElement).disabled).toBe(true);
    });
    await act(async () => { submit.resolve(ok({ payment: { id: 31, status: "pending" } })); });
    expect(await screen.findByText("Payment berhasil dibuat dan menunggu konfirmasi admin.")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "QA-INV-A" })).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([path, init]) => String(path) === detailPath(1) + "/payments" && init?.method === "POST")).toHaveLength(1);
  });
});
