import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useParams, Link, useLocation } from "wouter";
import { isAuthenticated, removeAuthToken } from "@/lib/auth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import {
  ArrowLeft, CheckCircle2, Clock, Package, FileText, AlertCircle,
  ThumbsUp, ThumbsDown, ExternalLink, Building2, ClipboardList,
} from "lucide-react";
import { toast } from "sonner";
import { useLanguage } from "@/i18n/LanguageContext";

// ── Types ─────────────────────────────────────────────────────────────────────

interface RfqDetail {
  id: number;
  rfq_number: string;
  status: string;
  approval_status: string;
  buyer_name: string;
  buyer_email: string;
  buyer_company: string | null;
  notes: string | null;
  required_delivery_date: string | null;
  delivery_address: string | null;
  destination_place_id: string | null;
  destination_lat: string | number | null;
  destination_lng: string | number | null;
  created_at: string;
  winner_selected_at: string | null;
  proposed_quote_id: number | null;
  pendingApproval: {
    id: number;
    status: string;
    requestedAt: string;
    responseNotes: string | null;
  } | null;
}

interface Quotation {
  id: number;
  rfqId: number;
  status: string;
  quotationNumber: string | null;
  paymentTerms: string | null;
  incoterm: string | null;
  deliveryLocation: string | null;
  notes: string | null;
  submittedAt: string | null;
  vendorName: string | null;
  vendorPhone: string | null;
  isInternalVendor: boolean;
  grandTotal: number;
  lines: Array<{
    rfqLineId: number;
    itemName: string | null;
    requestedQty: string | null;
   dealUnitPrice: string;
    offeredQty: string;
   dealSubtotal: string;
    currency: string | null;
    leadTimeDays: number | null;
    stockStatus: string | null;
    notes: string | null;
  }>;
}

interface PurchaseOrder {
  id: number;
  poNumber: string;
  status: string;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const STATUS_STEPS = [
  { key: "draft",           label: "Draft",              icon: FileText },
  { key: "submitted",       label: "Diajukan",           icon: ClipboardList },
  { key: "quoting",         label: "Proses",             icon: Clock },
  { key: "quoted",          label: "Penawaran Masuk",    icon: Package },
  { key: "customer_review", label: "Menunggu Anda",      icon: ThumbsUp },
  { key: "awarded",         label: "PO Dibuat",          icon: CheckCircle2 },
];

const STATUS_LABELS: Record<string, { label: string; color: string }> = {
  draft:           { label: "Draft",                     color: "bg-slate-100 text-slate-700" },
  submitted:       { label: "Diajukan",                  color: "bg-blue-100 text-blue-700" },
  quoting:         { label: "Proses Penawaran",          color: "bg-amber-100 text-amber-700" },
  quoted:          { label: "Penawaran Masuk",           color: "bg-cyan-100 text-cyan-700" },
  customer_review: { label: "Menunggu Persetujuan Anda", color: "bg-orange-100 text-orange-700" },
  awarded:         { label: "PO Telah Dibuat",           color: "bg-green-100 text-green-700" },
  cancelled:       { label: "Dibatalkan",                color: "bg-red-100 text-red-700" },
  expired:         { label: "Kedaluwarsa",               color: "bg-gray-100 text-gray-500" },
};

const idr = (n: number, locale: string) =>
  new Intl.NumberFormat(locale, { style: "currency", currency: "IDR", maximumFractionDigits: 0 }).format(n);

function mapsLink(placeId: string | null, lat: string | number | null, lng: string | number | null): string | null {
  if (placeId && lat != null && lng != null) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lat},${lng}`)}&query_place_id=${encodeURIComponent(placeId)}`;
  }
  return null;
}

function fmtDate(s: string | null | undefined, locale: string) {
  if (!s) return "—";
  return new Date(s).toLocaleDateString(locale, { day: "numeric", month: "long", year: "numeric" });
}

function translatedRfqStatus(t: (key: string, fallback?: string) => string, status: string, fallback: string) {
  const keys: Record<string, string> = {
    draft: "mktMyRfqs.rfqStatusDraft",
    submitted: "mktMyRfqs.rfqStatusSubmitted",
    quoting: "mktMyRfqs.rfqStatusQuoting",
    quoted: "mktMyRfqs.rfqStatusQuoted",
    customer_review: "mktMyRfqs.rfqStatusCustomerReview",
    awarded: "mktMyRfqs.rfqStatusAwarded",
    cancelled: "mktMyRfqs.rfqStatusCancelled",
    expired: "mktMyRfqs.rfqStatusExpired",
  };
  return keys[status] ? t(keys[status], fallback) : fallback;
}

// ── Component ─────────────────────────────────────────────────────────────────

export default function MktRfqDetailPage() {
  const { locale, t } = useLanguage();
  const { rfqId } = useParams<{ rfqId: string }>();
  const [, setLocation] = useLocation();
  const qc = useQueryClient();
  const rfqIdNum = Number(rfqId);
  const authed = isAuthenticated();

  const [rejectReason, setRejectReason] = useState("");
  const [showRejectForm, setShowRejectForm] = useState(false);

  // ── Data fetching ──────────────────────────────────────────────────────────

  const { data: rfqData, isLoading: rfqLoading, isError: rfqError, isFetching: rfqFetching } = useQuery<{ ok: boolean; data: RfqDetail }>({
    queryKey: ["mkt-rfq-detail", rfqIdNum],
    queryFn: async () => {
      const res = await fetch(`/api/mkt/portal/rfqs/${rfqIdNum}`, {
        credentials: "include",
      });
      if (res.status === 401) { removeAuthToken(); setLocation("/login"); throw new Error("Unauthorized"); }
      if (!res.ok) throw new Error(t("mktMyRfqs.fetchError", "Failed to load RFQ"));
      return res.json();
    },
    enabled: authed && !!rfqIdNum,
  });

  const rfq = rfqData?.data;
  const isCustomerReview = rfq?.status === "customer_review";
  const isAwarded = rfq?.status === "awarded";
  const isCancelled = rfq?.status === "cancelled" || rfq?.status === "expired";

  const { data: quotationData, isLoading: quotationLoading, isError: quotationError, isFetching: quotationFetching, refetch: refetchQuotation } = useQuery<{ ok: boolean; data: Quotation }>({
    queryKey: ["mkt-rfq-quotation", rfqIdNum],
    queryFn: async () => {
      const res = await fetch(`/api/mkt/portal/rfqs/${rfqIdNum}/quotation`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error(t("common.error", "Quotation unavailable"));
      return res.json();
    },
    enabled: !!rfqIdNum && (isCustomerReview || isAwarded),
    retry: false,
  });

  const { data: poData } = useQuery<{ ok: boolean; data: PurchaseOrder }>({
    queryKey: ["mkt-rfq-po", rfqIdNum],
    queryFn: async () => {
      const res = await fetch(`/api/mkt/portal/rfqs/${rfqIdNum}/purchase-order`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error("PO belum tersedia");
      return res.json();
    },
    enabled: !!rfqIdNum && isAwarded,
    retry: false,
  });

  const candidate = quotationData?.data;
  const expectedQuoteId = rfq?.proposed_quote_id;
  const quoteMatchesRfq = !!candidate && candidate.rfqId === rfqIdNum &&
    rfq?.id === rfqIdNum && (isAwarded || candidate.id === expectedQuoteId);
  const quoteAmountsValid = quoteMatchesRfq && Array.isArray(candidate.lines) && candidate.lines.length > 0 &&
    candidate.lines.every(line => {
      const qty = Number(line.offeredQty), price = Number(line.dealUnitPrice), subtotal = Number(line.dealSubtotal);
      return line.currency === "IDR" && [qty, price, subtotal].every(Number.isFinite) &&
        qty > 0 && price > 0 && subtotal > 0 && Math.abs(qty * price - subtotal) <= 0.00501;
    }) && Number.isFinite(candidate.grandTotal) && candidate.grandTotal > 0 &&
    Math.abs(candidate.lines.reduce((sum, line) => sum + Number(line.dealSubtotal), 0) - candidate.grandTotal) <= 0.00501;
  const quotation = !quotationError && quoteAmountsValid ? candidate : undefined;
  const decisionReady = authed && isCustomerReview && !rfqError && !rfqFetching &&
    !quotationFetching && !!quotation && ["submitted", "selected"].includes(quotation.status) &&
    !!quotation.paymentTerms?.trim();

  // ── Mutations ──────────────────────────────────────────────────────────────

  const approveMutation = useMutation({
    mutationFn: async () => {
      if (!decisionReady || !quotation) throw new Error("Quotation belum terverifikasi. Muat ulang sebelum menyetujui.");
      const res = await fetch(`/api/mkt/portal/rfqs/${rfqIdNum}/customer-approve`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedQuoteId: quotation.id }),
      });
      if (!res.ok) {
        const d = await res.json() as { error?: string };
        throw new Error(d.error ?? "Gagal menyetujui quotation");
      }
      return res.json() as Promise<{ ok: boolean; data: { poId: number; poNumber: string; vendorName: string } }>;
    },
    onSuccess: async (result) => {
      toast.success(`PO ${result.data.poNumber} berhasil dibuat!`);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["mkt-rfq-detail", rfqIdNum] }),
        qc.invalidateQueries({ queryKey: ["mkt-rfq-po", rfqIdNum] }),
        qc.invalidateQueries({ queryKey: ["mkt-my-rfqs"] }),
      ]);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const rejectMutation = useMutation({
    mutationFn: async () => {
      if (!decisionReady || !quotation) throw new Error("Quotation belum terverifikasi. Muat ulang sebelum menolak.");
      const res = await fetch(`/api/mkt/portal/rfqs/${rfqIdNum}/customer-reject`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ reason: rejectReason.trim() || "Ditolak oleh buyer", expectedQuoteId: quotation.id }),
      });
      if (!res.ok) {
        const d = await res.json() as { error?: string };
        throw new Error(d.error ?? "Gagal menolak quotation");
      }
      return res.json();
    },
    onSuccess: () => {
      toast.info("Quotation ditolak. Admin akan mengevaluasi kembali.");
      setShowRejectForm(false);
      setRejectReason("");
      void qc.invalidateQueries({ queryKey: ["mkt-rfq-detail", rfqIdNum] });
      void qc.invalidateQueries({ queryKey: ["mkt-my-rfqs"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  // ── Timeline ───────────────────────────────────────────────────────────────

  const statusOrder = ["draft", "submitted", "quoting", "quoted", "customer_review", "awarded"];
  const currentIdx = statusOrder.indexOf(rfq?.status ?? "");

  // Only show customer_review step if it's relevant to this RFQ's journey
  const visibleSteps = STATUS_STEPS.filter((s) => {
    if (s.key === "customer_review") return ["customer_review", "awarded"].includes(rfq?.status ?? "");
    return true;
  });

  // ── Loading / Error ────────────────────────────────────────────────────────

  if (rfqLoading) {
    return (
      <div className="min-h-screen bg-gray-50 py-8 px-4 max-w-2xl mx-auto space-y-4">
        <div className="flex items-center gap-3">
          <Skeleton className="h-8 w-8 rounded" />
          <Skeleton className="h-6 w-48" />
        </div>
        <Skeleton className="h-20 w-full rounded-xl" />
        <Skeleton className="h-32 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
    );
  }

  if (rfqError || !rfq) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center p-8">
        <div className="text-center space-y-3">
          <AlertCircle className="w-12 h-12 text-red-400 mx-auto" />
          <p className="text-red-700 font-medium">{t("mktMyRfqs.emptyRfq", "RFQ not found")}</p>
          <Link href="/marketplace/my-rfqs">
            <Button variant="outline">
              <ArrowLeft className="w-4 h-4 mr-2" />
              {t("mktPurchaseOrders.viewRfqs", "Back to RFQ list")}
            </Button>
          </Link>
        </div>
      </div>
    );
  }

  const statusConfig = STATUS_LABELS[rfq.status] ?? { label: rfq.status, color: "bg-gray-100 text-gray-700" };
  const po = poData?.data;

  return (
    <div className="min-h-screen bg-gray-50 pb-16">
      {/* Header */}
      <div className="bg-white border-b sticky top-0 z-10 px-4 py-3">
        <div className="max-w-2xl mx-auto flex items-center gap-3">
          <Link href="/marketplace/my-rfqs">
            <Button variant="ghost" size="icon" className="shrink-0">
              <ArrowLeft className="w-4 h-4" />
            </Button>
          </Link>
          <div className="flex-1 min-w-0">
            <h1 className="font-bold text-gray-900 truncate">{t("mktMyRfqs.viewDetail", "RFQ details")}</h1>
            <p className="text-xs font-mono text-muted-foreground">{rfq.rfq_number}</p>
          </div>
          <Badge className={statusConfig.color}>{statusConfig.label}</Badge>
        </div>
      </div>

      <div className="max-w-2xl mx-auto px-4 py-6 space-y-5">

        {/* PO Created Banner */}
        {isAwarded && po && (
          <Card className="border-green-300 bg-green-50">
            <CardContent className="p-4 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <CheckCircle2 className="w-6 h-6 text-green-600 shrink-0" />
                <div>
                  <p className="font-semibold text-green-800">{t("mktMyRfqs.poCreated", "Purchase Order created")}</p>
                  <p className="text-sm text-green-700 font-mono">{po.poNumber}</p>
                </div>
              </div>
              <Link href={`/marketplace/my-purchase-orders/${po.id}`}>
                <Button size="sm" className="bg-green-600 hover:bg-green-700 shrink-0">
                  <ExternalLink className="w-4 h-4 mr-1" />
                  {t("mktPurchaseOrders.pageTitle", "View PO")}
                </Button>
              </Link>
            </CardContent>
          </Card>
        )}

        {/* Customer Review Action Banner */}
        {isCustomerReview && (
          <Card className="border-orange-300 bg-orange-50">
            <CardContent className="p-4 space-y-3">
              <div className="flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-orange-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold text-orange-800">{t("mktMyRfqs.rfqStatusCustomerReview", "Quote awaiting your approval")}</p>
                  <p className="text-sm text-orange-700 mt-0.5">
                    {t("mktMyRfqs.actionRequired", "Review the selected vendor quote and provide your decision.")}
                  </p>
                </div>
              </div>

              {!decisionReady && (
                <p role="status" className="text-sm text-orange-800">Quotation belum terverifikasi; persetujuan dan penolakan dikunci.</p>
              )}
              {!showRejectForm ? (
                <div className="flex gap-2">
                  <Button
                    className="flex-1 bg-green-600 hover:bg-green-700"
                    onClick={() => approveMutation.mutate()}
                    disabled={!decisionReady || approveMutation.isPending || rejectMutation.isPending}
                  >
                    <ThumbsUp className="w-4 h-4 mr-1.5" />
                    {approveMutation.isPending ? "Memproses…" : "Setujui & Buat PO"}
                  </Button>
                  <Button
                    variant="outline"
                    className="flex-1 border-red-300 text-red-700 hover:bg-red-50"
                    onClick={() => setShowRejectForm(true)}
                    disabled={!decisionReady || approveMutation.isPending || rejectMutation.isPending}
                  >
                    <ThumbsDown className="w-4 h-4 mr-1.5" />
                    Tolak
                  </Button>
                </div>
              ) : (
                <div className="space-y-2">
                  <label className="text-sm font-medium text-orange-800">{t("mktMyRfqs.rejectionReason", "Rejection reason")}</label>
                  <Textarea
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    placeholder={t("customerApproval.rejectReasonPh", "Explain the rejection reason...")}
                    rows={3}
                    className="resize-none bg-white border-orange-200"
                  />
                  <div className="flex gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => { setShowRejectForm(false); setRejectReason(""); }}
                      disabled={rejectMutation.isPending}
                    >
                      Batal
                    </Button>
                    <Button
                      size="sm"
                      className="bg-red-600 hover:bg-red-700"
                      onClick={() => rejectMutation.mutate()}
                      disabled={!decisionReady || rejectMutation.isPending}
                    >
                      {rejectMutation.isPending ? "Memproses…" : "Konfirmasi Tolak"}
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {/* Status Timeline */}
        {!isCancelled && (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm text-muted-foreground uppercase tracking-wider">{t("mktMyRfqs.pageDesc", "RFQ progress")}</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="flex items-start">
                {visibleSteps.map((step, idx) => {
                  const stepIdx = statusOrder.indexOf(step.key);
                  const done    = currentIdx >= stepIdx;
                  const active  = currentIdx === stepIdx;
                  const isLast  = idx === visibleSteps.length - 1;
                  const Icon    = step.icon;
                  const activeCr = active && isCustomerReview;

                  return (
                    <div key={step.key} className="flex-1 flex flex-col items-center">
                      <div className="flex items-center w-full">
                        <div className={`flex-1 h-0.5 ${idx === 0 ? "invisible" : done && !active ? "bg-green-400" : "bg-gray-200"}`} />
                        <div className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 transition-colors
                          ${done ? (activeCr ? "bg-orange-500" : "bg-green-500") : "bg-gray-200"}`}>
                          <Icon className={`w-3.5 h-3.5 ${done ? "text-white" : "text-gray-400"}`} />
                        </div>
                        <div className={`flex-1 h-0.5 ${isLast ? "invisible" : currentIdx > stepIdx ? "bg-green-400" : "bg-gray-200"}`} />
                      </div>
                      <p className={`text-center text-[9px] mt-1 leading-tight px-0.5 max-w-[56px]
                        ${active ? (activeCr ? "text-orange-700 font-semibold" : "text-green-700 font-semibold") : done ? "text-gray-600" : "text-gray-400"}`}>
                        {translatedRfqStatus(t, step.key, step.label)}
                      </p>
                    </div>
                  );
                })}
              </div>
            </CardContent>
          </Card>
        )}

        {/* Cancelled Notice */}
        {isCancelled && (
          <Card className="border-red-200 bg-red-50">
            <CardContent className="p-4 flex items-center gap-3">
              <AlertCircle className="w-5 h-5 text-red-500 shrink-0" />
              <p className="text-red-700 text-sm font-medium">
                RFQ ini {rfq.status === "cancelled" ? "telah dibatalkan" : "telah kedaluwarsa"}.
              </p>
            </CardContent>
          </Card>
        )}

        {/* Quotation Detail */}
        {(isCustomerReview || isAwarded) && (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm flex items-center gap-2">
                <Building2 className="w-4 h-4 text-blue-500" />
                {t("customerApproval.priceBreakdownTitle", "Quote price details")}
              </CardTitle>
            </CardHeader>
            <CardContent>
              {quotationLoading && <Skeleton className="h-40 w-full" />}

              {!quotationLoading && quotation && (
                <div className="space-y-4">
                  <div className="grid grid-cols-2 gap-3 text-sm">
                    <div>
                      <p className="text-xs text-muted-foreground">{quotation.isInternalVendor ? "Vendor Internal" : "Penyedia"}</p>
                      <p className="font-semibold">{quotation.vendorName ?? "—"}</p>
                      {!quotation.isInternalVendor && (
                        <p className="text-[11px] text-muted-foreground mt-0.5">{t("tracking.contactUs", "All communication and transactions are managed through PT Cahaya Sejati Teknologi (CST).")}</p>
                      )}
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">{t("vendorQuote.grandTotalLabel", "Quote total")}</p>
                      <p className="font-bold text-green-700 text-lg">{idr(quotation.grandTotal, locale)}</p>
                    </div>
                    {quotation.paymentTerms && (
                      <div>
                        <p className="text-xs text-muted-foreground">{t("mktVendorQuote.paymentTerms", "Payment terms")}</p>
                        <p className="font-medium">{quotation.paymentTerms}</p>
                      </div>
                    )}
                    {quotation.incoterm && (
                      <div>
                        <p className="text-xs text-muted-foreground">{t("calculator.incoterms", "Incoterm")}</p>
                        <p className="font-medium">{quotation.incoterm}</p>
                      </div>
                    )}
                    {quotation.deliveryLocation && (
                      <div className="col-span-2">
                        <p className="text-xs text-muted-foreground">{t("productOrder.checkout.shippingAddress", "Delivery location")}</p>
                        <p className="font-medium">{quotation.deliveryLocation}</p>
                      </div>
                    )}
                    {quotation.quotationNumber && (
                      <div className="col-span-2">
                        <p className="text-xs text-muted-foreground">{t("vendorQuote.rfqNoLabel", "Quotation no.")}</p>
                        <p className="font-mono text-xs">{quotation.quotationNumber}</p>
                      </div>
                    )}
                  </div>

                  {quotation.lines.length > 0 && (
                    <div className="border-t pt-3 space-y-2">
                      <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{t("customerApproval.priceBreakdownTitle", "Item details")}</p>
                      {quotation.lines.map((line, i) => (
                        <div key={i} className="flex items-start justify-between gap-2 py-1.5 border-b border-gray-50 last:border-0">
                          <div className="flex-1 min-w-0">
                            <p className="font-medium text-sm truncate">{line.itemName ?? `Item #${line.rfqLineId}`}</p>
                            <p className="text-xs text-muted-foreground">
                              {line.offeredQty} × {idr(Number(line.dealUnitPrice), locale)}
                              {line.leadTimeDays != null ? ` · ${line.leadTimeDays} hari` : ""}
                            </p>
                          </div>
                           <p className="font-semibold text-sm shrink-0">{idr(Number(line.dealSubtotal), locale)}</p>
                        </div>
                      ))}
                      <div className="flex justify-between font-bold text-sm pt-1 border-t">
                        <span>Total</span>
                        <span className="text-green-700">{idr(quotation.grandTotal, locale)}</span>
                      </div>
                    </div>
                  )}

                  {quotation.notes && (
                    <div className="p-3 bg-blue-50 rounded-lg text-sm">
                      <p className="text-xs font-semibold text-blue-600 mb-1">{t("vendorDashboard.notesOptional", "Quote notes")}:</p>
                      <p className="text-blue-800">{quotation.notes}</p>
                    </div>
                  )}
                </div>
              )}

              {!quotationLoading && !quotation && (
                <div role="alert" className="space-y-2 text-sm text-red-700">
                  <p>Rincian quotation tidak tersedia atau tidak sesuai.</p>
                  <Button size="sm" variant="outline" onClick={() => void refetchQuotation()}>Coba lagi</Button>
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {/* RFQ Info */}
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm text-muted-foreground uppercase tracking-wider">{t("mktMyRfqs.viewDetail", "RFQ information")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2.5 text-sm">
            {rfq.buyer_company && (
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t("dashboard.company", "Company")}</span>
                <span className="font-medium">{rfq.buyer_company}</span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-muted-foreground">{t("customerApproval.forLabel", "Buyer")}</span>
              <span className="font-medium">{rfq.buyer_name}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">{t("mktPurchaseOrders.colCreatedAt", "Created")}</span>
              <span>{fmtDate(rfq.created_at, locale)}</span>
            </div>
            {rfq.required_delivery_date && (
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t("mktMyRfqs.requiredLabel", "Required date")}</span>
                <span className="font-medium text-orange-700">{fmtDate(rfq.required_delivery_date, locale)}</span>
              </div>
            )}
            {rfq.delivery_address && (
              <div className="flex items-start justify-between gap-4">
                <span className="text-muted-foreground shrink-0">{t("productOrder.checkout.shippingAddress", "Delivery address")}</span>
                <span className="text-right">
                  {rfq.delivery_address}
                  {mapsLink(rfq.destination_place_id, rfq.destination_lat, rfq.destination_lng) && (
                    <a
                      className="block text-xs text-blue-600 hover:underline mt-1"
                      href={mapsLink(rfq.destination_place_id, rfq.destination_lat, rfq.destination_lng)!}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {t("contactPage.locationViewMaps", "Open in Google Maps")}
                    </a>
                  )}
                </span>
              </div>
            )}
            {rfq.notes && (
              <div className="pt-2 border-t">
                <p className="text-muted-foreground text-xs mb-1">{t("booking.notes", "Notes")}:</p>
                <p className="text-gray-700">{rfq.notes}</p>
              </div>
            )}
          </CardContent>
        </Card>

      </div>
    </div>
  );
}
