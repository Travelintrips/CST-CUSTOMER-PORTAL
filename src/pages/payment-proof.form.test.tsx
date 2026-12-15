import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PaymentProofPage from "./payment-proof";

const route = vi.hoisted(() => ({ token: "qa-a" }));
vi.mock("wouter", () => ({ useParams: () => ({ token: route.token }) }));

const invoice = (suffix: string, extra: Record<string, unknown> = {}) => ({
  docNumber: "QA-DOC-" + suffix, invoiceNumber: "QA-INV-" + suffix,
  customerName: "QA-CUSTOMER-" + suffix, grandTotal: 1000,
  paymentStatus: "unpaid", proofUrl: null, proofRemarks: null,
  proofUploadedAt: null, dueDate: null, ...extra,
});
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const payload = (suffix: string, extra: Record<string, unknown> = {}) =>
  ok({ ok: true, invoice: invoice(suffix, extra) });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function mount(handler: (path: string, init?: RequestInit) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init));
  vi.stubGlobal("fetch", fetchMock);
  const view = render(<PaymentProofPage />);
  return { ...view, fetchMock };
}
function input() {
  const node = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (!node) throw new Error("File input missing");
  return node;
}
const send = () => screen.getByRole("button", { name: "Kirim Bukti Pembayaran" }) as HTMLButtonElement;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  route.token = "qa-a";
});

describe("Payment proof form safety", () => {
  it("matches the server 5 MB file limit and blocks oversized files", async () => {
    const { fetchMock } = mount(path => {
      if (path === "/api/payment-proof/qa-a") return payload("A");
      throw new Error("Unexpected request " + path);
    });
    await screen.findByText("QA-INV-A");
    expect(screen.getByText(/maks\. 5 MB/)).toBeTruthy();
    fireEvent.change(input(), { target: { files: [new File([new Uint8Array(5 * 1024 * 1024 + 1)], "too-large.pdf", { type: "application/pdf" })] } });
    expect(await screen.findByText(/maksimal 5 MB/)).toBeTruthy();
    expect(send().disabled).toBe(true);
    expect(fetchMock.mock.calls).toHaveLength(1);
  });

  it("rejects an unsupported or empty file before upload", async () => {
    const { fetchMock } = mount(() => payload("A"));
    await screen.findByText("QA-INV-A");
    fireEvent.change(input(), { target: { files: [new File(["x"], "bad.txt", { type: "text/plain" })] } });
    expect(await screen.findByText(/Tipe file tidak didukung/)).toBeTruthy();
    expect(send().disabled).toBe(true);
    fireEvent.change(input(), { target: { files: [new File([], "empty.pdf", { type: "application/pdf" })] } });
    expect(await screen.findByText(/maksimal 5 MB/)).toBeTruthy();
    expect(send().disabled).toBe(true);
    expect(fetchMock.mock.calls).toHaveLength(1);
  });

  it("clears the previous file and invoice when the payment link changes", async () => {
    const second = deferred<Response>();
    const view = mount(path => path.endsWith("qa-a") ? payload("A") : second.promise);
    await screen.findByText("QA-INV-A");
    fireEvent.change(input(), { target: { files: [new File(["proof"], "proof-a.pdf", { type: "application/pdf" })] } });
    expect(send().disabled).toBe(false);
    route.token = "qa-b";
    view.rerender(<PaymentProofPage />);
    expect(screen.queryByText("QA-INV-A")).toBeNull();
    expect(screen.queryByText("proof-a.pdf")).toBeNull();
    await act(async () => { second.resolve(payload("B")); });
    expect(await screen.findByText("QA-INV-B")).toBeTruthy();
    expect(send().disabled).toBe(true);
  });

  it("ignores an obsolete response when the token changes during loading", async () => {
    const first = deferred<Response>();
    const view = mount(path => path.endsWith("qa-a") ? first.promise : payload("B"));
    route.token = "qa-b";
    view.rerender(<PaymentProofPage />);
    expect(await screen.findByText("QA-INV-B")).toBeTruthy();
    await act(async () => { first.resolve(payload("A")); });
    expect(screen.queryByText("QA-INV-A")).toBeNull();
    expect(screen.getByText("QA-INV-B")).toBeTruthy();
  });

  it("recognizes an existing upload from its timestamp without a proof URL", async () => {
    mount(() => payload("A", { proofUploadedAt: "2026-12-01T00:00:00Z" }));
    expect(await screen.findByRole("heading", { name: "Bukti Pembayaran Diterima" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Kirim Bukti Pembayaran" })).toBeNull();
  });

  it("uses the intended token for one valid upload and prevents a pending result affecting a different link", async () => {
    const pending = deferred<Response>();
    const view = mount((path, init) => {
      if (path === "/api/payment-proof/qa-a") return payload("A");
      if (path === "/api/payment-proof/qa-a/upload" && init?.method === "POST") return pending.promise;
      if (path === "/api/payment-proof/qa-b") return payload("B");
      throw new Error("Unexpected request " + path);
    });
    await screen.findByText("QA-INV-A");
    fireEvent.change(input(), { target: { files: [new File(["proof"], "proof-a.pdf", { type: "application/pdf" })] } });
    fireEvent.click(send());
    await waitFor(() => expect(screen.getByRole("button", { name: "Mengunggah..." })).toBeTruthy());
    expect(input().disabled).toBe(true);
    route.token = "qa-b";
    view.rerender(<PaymentProofPage />);
    expect(await screen.findByText("QA-INV-B")).toBeTruthy();
    await act(async () => { pending.resolve(ok({ ok: true })); });
    expect(screen.queryByRole("heading", { name: "Bukti Pembayaran Diterima" })).toBeNull();
    expect(send().disabled).toBe(true);
    expect(view.fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });
});
