// Exact fixed-point amounts at the billing boundary. Never round a request.
// Shared payments.amount and sales_documents totals use NUMERIC(14,2).
const MAX_DB_CENTS = 99999999999999n;
function billingError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export function moneyCents(value, { database = false, positive = false } = {}) {
  const statusCode = database ? 409 : 400;
  if (typeof value !== "number" && typeof value !== "string") {
    throw billingError(statusCode, "Nominal pembayaran tidak valid; periksa rekonsiliasi.");
  }
  const raw = String(value);
  const match = /^(\d{1,16})(?:\.(\d{1,2})(0*))?$/.exec(raw);
  if (!match || (!database && match[3])) {
    throw billingError(statusCode, "Nominal pembayaran harus menggunakan maksimal dua angka desimal.");
  }
  const cents = BigInt(match[1]) * 100n + BigInt((match[2] || "").padEnd(2, "0"));
  if (cents > MAX_DB_CENTS || (positive && cents === 0n)) {
    throw billingError(statusCode, "Nominal pembayaran tidak valid.");
  }
  return cents;
}

export function centsAsDecimal(cents) {
  if (typeof cents !== "bigint" || cents < 0n || cents > MAX_DB_CENTS) {
    throw billingError(409, "Saldo invoice tidak valid; perlu rekonsiliasi.");
  }
  return (cents / 100n).toString() + "." + (cents % 100n).toString().padStart(2, "0");
}

export function invoiceBalance(invoice, totals) {
  const gross = moneyCents(invoice.grand_total, { database: true, positive: true });
  const credit = moneyCents(totals.credit_notes ?? 0, { database: true });
  const total = gross-credit;
  const recorded = moneyCents(invoice.amount_paid, { database: true });
  const paid = moneyCents(totals.paid, { database: true });
  const reserved = moneyCents(totals.reserved, { database: true });
  if (String(totals.invalid_amounts) !== "0" || credit > gross || recorded !== paid ||
      paid > total || reserved > total - paid) {
    throw billingError(409, "Saldo invoice dan pembayaran tidak konsisten; perlu rekonsiliasi.");
  }
  const expectedStatus = paid === total ? "paid" : paid > 0n ? "partial" : "unpaid";
  if (invoice.payment_status !== expectedStatus) {
    throw billingError(409, "Status pembayaran invoice tidak konsisten; perlu rekonsiliasi.");
  }
  return { total, paid, reserved, available: total - paid - reserved };
}

export function reserveInvoiceAmount(balance, amount) {
  const cents = amount == null ? balance.available : moneyCents(amount, { positive: true });
  if (cents <= 0n || cents > balance.available) {
    throw billingError(409, "Tidak ada saldo tersedia atau nominal melebihi sisa invoice.");
  }
  return cents;
}

export function confirmInvoiceAmount(balance, paymentAmount) {
  const cents = moneyCents(paymentAmount, { database: true, positive: true });
  if (cents > balance.reserved || balance.paid + cents > balance.total) {
    throw billingError(409, "Total payment melebihi saldo invoice; perlu rekonsiliasi.");
  }
  return { paid: balance.paid + cents, status: balance.paid + cents === balance.total ? "paid" : "partial" };
}

export function validatePaymentReplay(payment, { invoiceId, requestedAmount, requestedMethod }) {
  if (Number(payment.ref_id) !== Number(invoiceId)) {
    throw billingError(409, "Idempotency-Key sudah digunakan untuk invoice lain.");
  }
  if (payment.payment_method !== requestedMethod ||
      (requestedAmount != null && moneyCents(requestedAmount, { positive: true }) !==
        moneyCents(payment.amount, { database: true, positive: true }))) {
    throw billingError(409, "Idempotency-Key sudah digunakan untuk detail pembayaran berbeda.");
  }
}

// The shared provider enum currently contains only paylabs. Distinguish the
// portal's synthetic manual reservation by its complete persisted provenance,
// not by the enum or a customer-supplied payment method.
export function isPortalManualPayment(payment) {
  const raw = payment?.raw;
  const key = raw?.idempotencyKey;
  return payment?.provider === "paylabs" &&
    raw?.source === "customer_portal" &&
    typeof key === "string" && key.length >= 8 && key.length <= 160 &&
    payment.provider_merchant_trade_no === key &&
    payment.provider_order_id === `portal-${payment.ref_id}-${key}` &&
    payment.payment_url == null;
}
