// Exact fixed-point amounts at the billing boundary. Never round a request.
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
  if (cents > BigInt(Number.MAX_SAFE_INTEGER) || (positive && cents === 0n)) {
    throw billingError(statusCode, "Nominal pembayaran tidak valid.");
  }
  return cents;
}

export function centsAsDecimal(cents) {
  if (typeof cents !== "bigint" || cents < 0n || cents > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw billingError(409, "Saldo invoice tidak valid; perlu rekonsiliasi.");
  }
  return (cents / 100n).toString() + "." + (cents % 100n).toString().padStart(2, "0");
}

export function invoiceBalance(invoice, totals) {
  const total = moneyCents(invoice.grand_total, { database: true, positive: true });
  const recorded = moneyCents(invoice.amount_paid, { database: true });
  const paid = moneyCents(totals.paid, { database: true });
  const reserved = moneyCents(totals.reserved, { database: true });
  if (String(totals.invalid_amounts) !== "0" || recorded !== paid ||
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
