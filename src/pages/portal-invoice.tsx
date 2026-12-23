import { useEffect, useRef, useState } from "react";
import { useLocation, Link, useSearch } from "wouter";
import { isAuthenticated } from "@/lib/auth";
import { useQuery } from "@tanstack/react-query";
import { Receipt, CreditCard, Clock, CheckCircle2, AlertCircle, ArrowRight, ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useLanguage } from "@/i18n/LanguageContext";

interface InvoiceItem {
  id: number;
  invoiceNumber: string;
  amount: number;
  amountPaid?: number;
  creditNoteAmount?: number;
  netInvoiceAmount?: number;
  reconciliationRequired?: boolean;
  outstanding?: number;
  status: string;
  paymentStatus?: string;
  invoiceStatus?: string;
  dueDate: string | null;
  createdAt: string;
  orderNumber?: string;
}

interface InvoiceDetail extends InvoiceItem {
  documentNumber?: string;
  canDownload?: boolean;
  paymentProof?: { uploaded: boolean; uploadedAt: string | null; remarks: string | null };
  lines?: Array<{ id: number; name: string; quantity: number; subtotal: number }>;
  payments?: Array<{
    id: number;
    amount: number;
    status: string;
    paymentMethod?: string | null;
    providerMerchantTradeNo?: string | null;
    refundStatus?: string | null;
    refundedAmount?: number;
    paidAt?: string | null;
    createdAt: string;
  }>;
}

function idr(n: number) {
  return new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR", minimumFractionDigits: 0 }).format(n);
}

const STATUS_COLOR: Record<string, string> = {
  unpaid:  "bg-orange-100 text-orange-700",
  partial: "bg-amber-100 text-amber-700",
  paid:    "bg-emerald-100 text-emerald-700",
  overdue: "bg-red-100 text-red-700",
  pending: "bg-yellow-100 text-yellow-700",
  cancelled: "bg-slate-200 text-slate-700",
};

const STATUS_LABEL: Record<string, string> = {
  unpaid: "Belum dibayar",
  partial: "Sebagian dibayar",
  paid: "Lunas",
  overdue: "Jatuh tempo",
  pending: "Menunggu konfirmasi",
  waiting_confirmation: "Menunggu konfirmasi",
  confirmed: "Dikonfirmasi",
  rejected: "Ditolak",
  failed: "Gagal",
  expired: "Kedaluwarsa",
  cancelled: "Dibatalkan",
};

export default function PortalInvoice() {
  const [, setLocation] = useLocation();
  const search = useSearch();
  const requestedInvoiceId = Number(new URLSearchParams(search).get("invoice") ?? 0);
  const authed = isAuthenticated();
  const { t, locale } = useLanguage();
  const [selected, setSelected] = useState<InvoiceDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState<number | null>(null);
  const [detailError, setDetailError] = useState("");
  const [paymentSubmitting, setPaymentSubmitting] = useState(false);
  const [paymentMessage, setPaymentMessage] = useState("");
  const paymentInFlight=useRef(false);
  const detailRequest=useRef(0);
  const attemptedDeepLink=useRef(0);
  const pendingKeys=useRef(new Map<number,string>());

  useEffect(() => {
    if (!authed) setLocation("/login");
  }, [authed, setLocation]);

  const { data: invoices = [], isLoading, isError, isFetching, refetch } = useQuery<InvoiceItem[]>({
    queryKey: ["portal-invoices"],
    queryFn: async () => {
      const r = await fetch("/api/portal/me/invoices", { credentials: "include" });
      if (!r.ok) throw new Error("Daftar invoice gagal dimuat.");
      const rows: unknown = await r.json();
      if (!Array.isArray(rows)) throw new Error("Daftar invoice tidak valid.");
      return rows as InvoiceItem[];
    },
    enabled: authed,
    staleTime: 60_000,
    retry: false,
  });

  useEffect(() => {
    if (!isError) return;
    // A failed list refresh must not resurrect a previously selected detail.
    ++detailRequest.current;
    setSelected(null);
    setDetailLoading(null);
    attemptedDeepLink.current = 0;
  }, [isError]);

  useEffect(() => {
    if (isError || !authed || !Number.isInteger(requestedInvoiceId) || requestedInvoiceId <= 0) { attemptedDeepLink.current=0; return; }
    if (paymentInFlight.current || attemptedDeepLink.current===requestedInvoiceId || selected?.id === requestedInvoiceId || detailLoading === requestedInvoiceId) return;
    if (!invoices.some((invoice) => invoice.id === requestedInvoiceId)) return;
    attemptedDeepLink.current=requestedInvoiceId;
    void openDetail(requestedInvoiceId);
  }, [authed, requestedInvoiceId, invoices, selected?.id, detailLoading, isError]);

  if (!authed) return null;

  const unpaidInvoices = invoices.filter(i => i.status !== "paid" && i.status !== "cancelled");
  const totalVerified = !isError && !isLoading && unpaidInvoices.every(i =>
    !i.reconciliationRequired && Number.isFinite(i.outstanding) && (i.outstanding ?? -1) >= 0);
  const unpaidTotal = totalVerified ? unpaidInvoices.reduce((s, i) => s + (i.outstanding ?? 0), 0) : 0;

  const dateLocale = locale.startsWith("ar") ? "ar-SA" : locale.startsWith("zh") ? "zh-CN" : locale.startsWith("fr") ? "fr-FR" : "id-ID";

  async function openDetail(id: number, refresh=false) {
    if(paymentInFlight.current&&!refresh)return;
    const generation=++detailRequest.current;
    setSelected(null);
    setDetailLoading(id);
    setDetailError("");
    if(!refresh)setPaymentMessage("");
    try {
      const response = await fetch(`/api/portal/me/invoices/${id}`, { credentials: "include", cache: "no-store" });
      const body = await response.json();
      if (!response.ok) throw new Error(body.message ?? body.error ?? "Gagal memuat detail invoice");
      if(!body||body.id!==id)throw Error("Identitas invoice tidak sesuai.");
      if(generation===detailRequest.current)setSelected(body as InvoiceDetail);
    } catch (cause) {
      if(generation===detailRequest.current)setDetailError(cause instanceof Error ? cause.message : "Gagal memuat detail invoice");
    } finally {
      if(generation===detailRequest.current)setDetailLoading(null);
    }
  }

  async function submitPayment() {
    if (isError || !selected || selected.status==="cancelled" || selected.status==="paid" || selected.invoiceStatus!=="invoiced" || selected.reconciliationRequired || !Number.isFinite(selected.outstanding) || (selected.outstanding ?? 0) <= 0 || detailLoading!==null || paymentSubmitting || paymentInFlight.current) return;
    paymentInFlight.current=true;
    setPaymentSubmitting(true);
    setPaymentMessage("");
    try {
      const randomPart = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const key=pendingKeys.current.get(selected.id)??`portal-payment-${selected.id}-${randomPart}`;
      pendingKeys.current.set(selected.id,key);
      const response = await fetch(`/api/portal/me/invoices/${selected.id}/payments`, {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify({ paymentMethod: "portal_manual" }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.message ?? "Gagal membuat payment");
      pendingKeys.current.delete(selected.id);
      setPaymentMessage("Payment berhasil dibuat dan menunggu konfirmasi admin.");
      const refreshed = await refetch();
      if (!refreshed.isError) await openDetail(selected.id, true);
    } catch (cause) {
      setPaymentMessage(cause instanceof Error ? cause.message : "Gagal membuat payment");
    } finally {
      paymentInFlight.current=false;
      setPaymentSubmitting(false);
    }
  }

  return (
    <div className="min-h-[calc(100vh-80px)] bg-gray-50 py-8">
      <div className="container px-4 md:px-6 max-w-5xl">

        <button
          onClick={() => window.history.length > 1 ? window.history.back() : setLocation("/dashboard")}
          className="inline-flex items-center gap-1.5 mb-5 text-[12px] font-semibold px-3 py-1.5 rounded-lg text-slate-500 hover:text-slate-800 bg-white hover:bg-slate-50 border border-slate-200 transition-all shadow-sm"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> {t("common.back")}
        </button>

        <div className="mb-8 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold text-slate-900">{t("portalInvoice.title")}</h1>
            <p className="text-slate-500 mt-1">{t("portalInvoice.subtitle")}</p>
          </div>
          {totalVerified && unpaidTotal > 0 && (
            <div className="flex items-center gap-2 px-4 py-2.5 bg-orange-50 border border-orange-200 rounded-xl">
              <AlertCircle className="h-4 w-4 text-orange-600 shrink-0" />
              <div>
                <p className="text-xs text-orange-500">{t("portalInvoice.totalUnpaid")}</p>
                <p className="text-sm font-bold text-orange-700">{idr(unpaidTotal)}</p>
              </div>
            </div>
          )}
        </div>

        {!isLoading && !isError && !totalVerified && (
          <p role="status" className="mb-4 text-sm text-orange-800">Total saldo belum dapat diverifikasi; sebagian invoice memerlukan rekonsiliasi.</p>
        )}
        <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-100 flex items-center gap-3">
            <Receipt className="h-5 w-5 text-sky-600" />
            <h2 className="font-semibold text-slate-800">{t("portalInvoice.invoiceList")}</h2>
          </div>

          {isLoading ? (
            <div className="space-y-3 p-6">
              {[1,2,3].map(i => <div key={i} className="h-16 bg-slate-100 rounded-xl animate-pulse" />)}
            </div>
          ) : isError ? (
            <div role="alert" className="space-y-3 p-6 text-sm text-red-700">
              <p>Daftar invoice belum dapat diverifikasi. Saldo dan pembayaran tidak tersedia.</p>
              <Button type="button" variant="outline" disabled={isFetching} onClick={() => void refetch()}>
                Muat ulang daftar invoice
              </Button>
            </div>
          ) : invoices.length > 0 ? (
            <div className="divide-y divide-slate-100">
              {invoices.map((inv) => (
                <div key={inv.id} className="flex items-center justify-between px-6 py-4 hover:bg-slate-50 transition-colors">
                  <div className="flex items-center gap-4">
                    <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${
                      inv.status === "paid" ? "bg-emerald-50" : "bg-orange-50"
                    }`}>
                      {inv.status === "paid"
                        ? <CheckCircle2 className="h-5 w-5 text-emerald-600" />
                        : <CreditCard className="h-5 w-5 text-orange-600" />
                      }
                    </div>
                    <div>
                      <p className="font-semibold text-slate-800 text-sm">{inv.invoiceNumber}</p>
                      {inv.orderNumber && (
                        <p className="text-xs text-slate-400">
                          {t("portalInvoice.orderRef").replace("{number}", inv.orderNumber)}
                        </p>
                      )}
                      <p className="text-xs text-slate-400">
                        {new Date(inv.createdAt).toLocaleDateString(dateLocale)}
                        {inv.dueDate && ` · ${t("portalInvoice.dueDateLabel")}: ${new Date(inv.dueDate).toLocaleDateString(dateLocale)}`}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <div className="text-right">
                      <p className="font-bold text-slate-800 text-sm">{idr(inv.amount)}</p>
                      <Badge className={`text-[11px] ${STATUS_COLOR[inv.status] ?? "bg-slate-100 text-slate-600"}`}>
                        {STATUS_LABEL[inv.status] ?? inv.status}
                      </Badge>
                      {inv.paymentStatus && inv.paymentStatus !== inv.status && (
                        <p className="text-[11px] text-slate-400 mt-1">
                          {STATUS_LABEL[inv.paymentStatus] ?? inv.paymentStatus}
                        </p>
                      )}
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void openDetail(inv.id)}
                      disabled={paymentSubmitting || detailLoading === inv.id}
                      className="text-[12px] h-8 px-3 gap-1.5 shrink-0"
                    >
                      {detailLoading === inv.id ? "Memuat…" : "Lihat detail"}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-20 px-6 text-center">
              <div className="w-16 h-16 rounded-2xl bg-sky-50 flex items-center justify-center mb-4">
                <Clock className="h-8 w-8 text-sky-400" />
              </div>
              <h3 className="text-lg font-semibold text-slate-700 mb-2">{t("portalInvoice.emptyTitle")}</h3>
              <p className="text-slate-400 text-sm max-w-sm">{t("portalInvoice.emptyDesc")}</p>
              <Link href="/orders" className="mt-6">
                <Button variant="outline" className="gap-2">
                  {t("portalInvoice.viewShipments")} <ArrowRight className="h-4 w-4" />
                </Button>
              </Link>
            </div>
          )}
        </div>

        {detailError && (
          <div role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {detailError}
          </div>
        )}

        {paymentMessage && (
          <div role="status" className={`mt-4 rounded-lg px-4 py-3 text-sm ${
            paymentMessage.includes("berhasil")
              ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
              : "bg-red-50 text-red-700 border border-red-200"
          }`}>
            {paymentMessage}
          </div>
        )}

        {selected && !isError && (
          <section className="mt-6 bg-white rounded-2xl border border-slate-200 overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between gap-3">
              <div>
                <p className="text-xs text-slate-400 uppercase tracking-wide">Detail invoice</p>
                <h2 className="font-semibold text-slate-800">{selected.invoiceNumber}</h2>
              </div>
              <button
                type="button"
                disabled={paymentSubmitting}
                onClick={() => { if(paymentInFlight.current)return; ++detailRequest.current; setDetailLoading(null); setSelected(null); setPaymentMessage(""); setLocation("/portal-invoice"); }}
                className="text-sm text-slate-500 hover:text-slate-800"
              >
                Tutup
              </button>
            </div>
            <div className="p-6 space-y-5">
              <div className="grid gap-4 sm:grid-cols-3">
                <div>
                  <p className="text-xs text-slate-400">Total invoice</p>
                  <p className="font-semibold text-slate-800">{idr(selected.amount)}</p>
                  {(selected.creditNoteAmount ?? 0)>0 && <><p className="text-xs text-slate-500">Credit note: −{idr(selected.creditNoteAmount ?? 0)}</p><p className="text-sm font-medium">Total bersih: {idr(selected.netInvoiceAmount ?? selected.amount)}</p></>}
                </div>
                <div>
                  <p className="text-xs text-slate-400">Sudah dibayar</p>
                  <p className="font-semibold text-emerald-700">{idr(selected.amountPaid ?? 0)}</p>
                </div>
                <div>
                  <p className="text-xs text-slate-400">Sisa pembayaran</p>
                  <p className="font-semibold text-orange-700">{idr(selected.outstanding ?? selected.amount)}</p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Badge className={STATUS_COLOR[selected.status] ?? "bg-slate-100 text-slate-600"}>
                  {STATUS_LABEL[selected.status] ?? selected.status}
                </Badge>
                {selected.reconciliationRequired && <span className="text-xs text-red-700">Perlu rekonsiliasi Finance; pembayaran dikunci.</span>}
                {selected.invoiceStatus && (
                  <span className="text-xs text-slate-500">Invoice: {selected.invoiceStatus}</span>
                )}
              </div>

              {selected.payments && selected.payments.length > 0 && (
                <div className="rounded-xl border border-slate-100 divide-y">
                  <p className="px-4 py-3 text-sm font-semibold text-slate-700">Riwayat payment</p>
                  {selected.payments.map((payment) => (
                    <div key={payment.id} className="px-4 py-3 flex flex-wrap justify-between gap-2 text-sm">
                      <span className="text-slate-500">
                        {new Date(payment.createdAt).toLocaleDateString(dateLocale)} · {payment.paymentMethod ?? "Manual"}
                      </span>
                      <span className="font-medium text-slate-700">
                        {idr(payment.amount)} · {payment.refundStatus==='refunded'?'Dikembalikan penuh':payment.refundStatus==='partially_refunded'?'Refund parsial':STATUS_LABEL[payment.status] ?? payment.status}
                        {(payment.refundedAmount??0)>0 && <span className="block text-xs text-slate-500">Refund: {idr(payment.refundedAmount??0)}</span>}
                        {payment.providerMerchantTradeNo && <span className="block text-xs text-slate-500 break-all">Referensi: {payment.providerMerchantTradeNo}</span>}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {selected.status !== "paid" && selected.status !== "cancelled" && !selected.reconciliationRequired && Number.isFinite(selected.outstanding) && (selected.outstanding ?? 0) > 0 && selected.invoiceStatus === "invoiced" && (
                <Button
                  onClick={() => void submitPayment()}
                  disabled={paymentSubmitting}
                  className="bg-sky-600 hover:bg-sky-700 text-white gap-2"
                >
                  <CreditCard className="h-4 w-4" />
                  {paymentSubmitting ? "Membuat payment…" : "Ajukan pembayaran"}
                </Button>
              )}
            </div>
          </section>
        )}

      </div>
    </div>
  );
}
