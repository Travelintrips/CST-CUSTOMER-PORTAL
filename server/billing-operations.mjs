import { tenantScopeSql } from "./tenant-scope.mjs";
import { pool, query } from "./db.mjs";
import { centsAsDecimal, invoiceBalance, reserveInvoiceAmount, confirmInvoiceAmount, validatePaymentReplay, isPortalManualPayment } from "./billing-money.mjs";
import { signedPaymentProofUrl } from "./storage.mjs";
import {
  bestEffortNotificationWrite,
  notifyAdmins,
  notifyPortalCustomers,
} from "./notification-service.mjs";

const INVOICEABLE_STATUSES = new Set(["confirmed", "done", "completed"]);
const ADMIN_PAYMENT_STATUSES = new Set(["paid", "failed", "expired", "cancelled"]);
const PAYMENT_TRANSITIONS = {
  pending: new Set(["paid", "failed", "expired", "cancelled"]),
  paid: new Set(),
  failed: new Set(),
  expired: new Set(),
  cancelled: new Set(),
};

function fail(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
}

function requirePaymentCompanyMatch(payment, invoice) {
  if (payment.company_id !== invoice.company_id) {
    fail(409, "Perusahaan payment dan invoice tidak sesuai; perlu rekonsiliasi.");
  }
}

function integer(value, label) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) fail(400, `${label} tidak valid.`);
  return parsed;
}


function text(value, fallback = null) {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function idempotencyKey(request, body) {
  return text(request.headers["idempotency-key"]) ?? text(body?.idempotencyKey);
}

async function withTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await work((sql, values) => client.query(sql, values));
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function accessibleCompanyIds(user, db = query) {
  const result = await db(
    `select company_id
       from public.portal_company_members
      where portal_customer_id = $1
        and is_active = true
        and company_id is not null`,
    [user.id],
  );
  return result.rows.map((row) => Number(row.company_id)).filter(Number.isInteger);
}

function mapPayment(row) {
  return {
    id: Number(row.id),
    refKind: row.ref_kind,
    refId: Number(row.ref_id),
    refDocNumber: row.ref_doc_number,
    amount: Number(row.amount ?? 0),
    status: row.status,
    refundStatus: row.refund_amount != null ? "refunded" : null,
    refundedAmount: row.refund_amount == null ? 0 : Number(row.refund_amount),
    provider: row.provider,
    providerOrderId: row.provider_order_id ?? null,
    providerMerchantTradeNo: row.provider_merchant_trade_no,
    paymentMethod: row.payment_method ?? null,
    paymentUrl: row.payment_url ?? null,
    expiredAt: row.expired_at ?? null,
    paidAt: row.paid_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function invoiceStatus(row) {
  if (row.payment_status === "paid") return "paid";
  if (row.due_date && new Date(row.due_date).getTime() < Date.now()) return "overdue";
  return row.payment_status === "partial" ? "partial" : "unpaid";
}

function mapInvoice(row) {
  return {
    id: Number(row.id),
    invoiceNumber: row.invoice_number ?? `INV-${row.doc_number}`,
    documentNumber: row.doc_number,
    orderNumber: row.doc_number,
    amount: Number(row.grand_total ?? 0),
    grandTotal: Number(row.grand_total ?? 0),
    totalAmount: Number(row.total_amount ?? 0),
    amountPaid: Number(row.amount_paid ?? 0),
    outstanding: Math.max(0, Number(row.grand_total ?? 0) - Number(row.amount_paid ?? 0)),
    status: invoiceStatus(row),
    paymentStatus: row.payment_status,
    invoiceStatus: row.invoice_status,
    documentStatus: row.status,
    customerId: row.customer_id == null ? null : Number(row.customer_id),
    customerName: row.customer_name,
    companyId: row.company_id == null ? null : Number(row.company_id),
    dueDate: row.due_date,
    invoiceDate: row.invoice_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    notes: row.notes ?? null,
  };
}

async function invoiceCustomerIds(db, invoice) {
  const result = await db(
    `select id
       from public.portal_customers
      where $1::int is not null and id = $1::int
     union
     select pcm.portal_customer_id as id
       from public.portal_company_members pcm
      where $2::int is not null
        and pcm.company_id = $2::int
        and pcm.is_active = true`,
    [invoice.customer_id, invoice.company_id],
  );
  return result.rows.map((row) => Number(row.id)).filter(Number.isInteger);
}

async function writeBillingActivity(db, { user, action, invoice, oldValue = null, newValue = null, deduplicationKey, description }) {
  await db(
    `insert into public.activity_logs
       (actor_type, actor_id, actor_name, action, old_value, new_value, description, deduplication_key)
     values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)
     on conflict (deduplication_key) where deduplication_key is not null do nothing`,
    [
      user.role === "admin" ? "admin" : "customer",
      String(user.id),
      user.name ?? user.email ?? `Portal user ${user.id}`,
      action,
      JSON.stringify(oldValue),
      JSON.stringify(newValue),
      description,
      deduplicationKey,
    ],
  );
}

async function notifyInvoiceCustomers(db, invoice, { eventKey, type, title, message, payload = {} }) {
  return bestEffortNotificationWrite(db, async () => {
    const customerIds = await invoiceCustomerIds(db, invoice);
    return notifyPortalCustomers(db, {
      customerIds,
      eventKey,
      type,
      title,
      message,
      resourceType: payload.paymentId ? "payment" : "invoice",
      resourceId: payload.paymentId ?? invoice.id,
      link: "/portal-invoice",
      payload: {
        invoiceId: Number(invoice.id),
        invoiceNumber: invoice.invoice_number ?? `INV-${invoice.doc_number}`,
        documentNumber: invoice.doc_number,
        ...payload,
      },
    });
  });
}

async function notifyInvoiceAdmins(db, invoice, {
  eventKey,
  type,
  title,
  message,
  payload = {},
}) {
  return notifyAdmins(db, {
    eventKey,
    type,
    title,
    message,
    resourceType: payload.paymentId ? "payment" : "invoice",
    resourceId: payload.paymentId ?? invoice.id,
    link: "/admin?tab=service-operations",
    payload: {
      invoiceId: Number(invoice.id),
      invoiceNumber: invoice.invoice_number ?? `INV-${invoice.doc_number}`,
      documentNumber: invoice.doc_number,
      ...payload,
    },
  });
}

const INVOICE_COLUMNS = `
  id, doc_number, kind, status, invoice_status, payment_status, amount_paid,
  customer_id, customer_name, total_amount, grand_total, company_id, due_date,
  invoice_number, invoice_date, created_at, updated_at, notes,
  proof_url, payment_proof_token, proof_uploaded_at, proof_remarks
`;

async function loadInvoice(id, user, { db = query, admin = false, forUpdate = false } = {}) {
  const documentId = integer(id, "Invoice");
  if (admin) {
    const result = await db(
      `select ${INVOICE_COLUMNS}
         from public.sales_documents
        where id = $1
        limit 1${forUpdate ? " for update" : ""}`,
      [documentId],
    );
    if (!result.rows[0]) fail(404, "Invoice tidak ditemukan.");
    return result.rows[0];
  }

  const companyIds = await accessibleCompanyIds(user, db);
  const result = await db(
    `select ${INVOICE_COLUMNS}
       from public.sales_documents
      where id = $3
        and invoice_status = 'invoiced'
        and ${tenantScopeSql({ owner: "customer_id", companyParam: 2 })}
      limit 1${forUpdate ? " for update" : ""}`,
    [user.id, companyIds, documentId],
  );
  if (!result.rows[0]) fail(404, "Invoice tidak ditemukan.");
  return result.rows[0];
}

async function listInvoices(user, { admin = false } = {}) {
  if (admin) {
    const result = await query(
      `select ${INVOICE_COLUMNS}
         from public.sales_documents
        where invoice_status in ('to_invoice', 'invoiced')
        order by created_at desc
        limit 500`,
    );
    return result.rows.map(mapInvoice);
  }

  const companyIds = await accessibleCompanyIds(user);
  const result = await query(
    `select ${INVOICE_COLUMNS}
       from public.sales_documents
      where invoice_status = 'invoiced'
        and ${tenantScopeSql({ owner: "customer_id", companyParam: 2 })}
      order by created_at desc
      limit 100`,
    [user.id, companyIds],
  );
  return result.rows.map(mapInvoice);
}


// CP-019C: optional canonical refund ledger is owned by CST-SUPER-APP.
// No local migration, refund initiation, or payment status overwrite.
async function hasRefundLedger(db) {
  return (await db("select to_regclass('public.customer_portal_payment_refunds') is not null as installed")).rows[0].installed === true;
}
async function rejectRefundedReplay(db,paymentId) {
  if (!(await hasRefundLedger(db))) return;
  const r=await db("select payment_id from public.customer_portal_payment_refunds where payment_id=$1",[paymentId]);
  if(r.rows.length) fail(409,"Pembayaran sudah dikembalikan melalui Finance; gunakan pembayaran baru.");
}
async function loadPaymentTotals(db, invoiceId, companyId) {
  const installed=await hasRefundLedger(db);
  if(!installed){
    const legacy=await db(
      `select coalesce(sum(amount) filter (where status = 'paid'), 0) as paid,
            coalesce(sum(amount) filter (where status = 'pending'), 0) as reserved,
            count(*) filter (where status in ('paid', 'pending') and
              (amount is null or amount <= 0 or amount <> trunc(amount::numeric, 2)
                or company_id is distinct from $2)) as invalid_amounts
       from public.payments where ref_kind = 'sales' and ref_id = $1`,
      [invoiceId,companyId]);
    return legacy.rows[0];
  }
  const result=await db(
    `select coalesce(sum(p.amount) filter (where p.status = 'paid'), 0) - coalesce(sum(r.amount),0) as paid,
            coalesce(sum(p.amount) filter (where p.status = 'pending'), 0) as reserved,
            count(*) filter (where (p.status in ('paid', 'pending') and
              (p.amount is null or p.amount <= 0 or p.amount <> trunc(p.amount::numeric, 2)
                or p.company_id is distinct from $2))
              or (r.payment_id is not null and (r.company_id is distinct from $2 or r.sales_document_id is distinct from $1 or p.status<>'paid' or r.amount<>p.amount or r.journal_entry_id is null))) as invalid_amounts
       from public.payments p
       left join public.customer_portal_payment_refunds r on r.payment_id=p.id
      where p.ref_kind = 'sales' and p.ref_id = $1`,[invoiceId,companyId]);
  return result.rows[0];
}

async function paymentsForInvoice(id, companyId, db = query) {
  const installed=await hasRefundLedger(db);
  const result = await db(
    `select p.id,p.ref_kind,p.ref_id,p.ref_doc_number,p.amount,p.status,p.provider,
            p.provider_order_id,p.provider_merchant_trade_no,p.payment_method,
            p.payment_url,p.expired_at,p.paid_at,p.created_at,p.updated_at
            ${installed?",r.amount as refund_amount":""}
       from public.payments p
       ${installed?"left join public.customer_portal_payment_refunds r on r.payment_id=p.id and r.company_id=p.company_id and r.sales_document_id=p.ref_id":""}
      where p.ref_kind='sales' and p.ref_id=$1 and p.company_id is not distinct from $2
      order by p.created_at desc,p.id desc`,[id,companyId]);
  return result.rows.map(mapPayment);
}

async function linesForInvoice(id, db = query) {
  const result = await db(
    `select id, document_id, product_id, name, description, quantity,
            unit_price, subtotal, sales_uom_id, base_qty, meta,
            product_scope, service_scope
       from public.sales_document_lines
      where document_id = $1
      order by id`,
    [id],
  );
  return result.rows.map((row) => ({
    id: Number(row.id),
    documentId: Number(row.document_id),
    productId: row.product_id == null ? null : Number(row.product_id),
    name: row.name,
    description: row.description ?? null,
    quantity: Number(row.quantity ?? 0),
    unitPrice: Number(row.unit_price ?? 0),
    subtotal: Number(row.subtotal ?? 0),
    salesUomId: row.sales_uom_id == null ? null : Number(row.sales_uom_id),
    baseQty: row.base_qty == null ? null : Number(row.base_qty),
    meta: row.meta ?? null,
    productScope: row.product_scope ?? null,
    serviceScope: row.service_scope ?? null,
  }));
}

async function paymentProofForInvoice(row) {
  const token = row.payment_proof_token ?? null;
  return {
    uploaded: Boolean(row.proof_url || row.proof_uploaded_at),
    url: row.proof_url && token ? await signedPaymentProofUrl({ token, path: row.proof_url }) : null,
    token,
    uploadedAt: row.proof_uploaded_at ?? null,
    remarks: row.proof_remarks ?? null,
  };
}

export async function handleCustomerInvoices({ request, response, user, sendJson, sendError, invoiceId = null }) {
  try {
    if (request.method === "GET" && invoiceId == null) {
      sendJson(response, 200, await listInvoices(user));
      return;
    }
    if (request.method === "GET" && invoiceId != null) {
      const row = await loadInvoice(invoiceId, user);
      sendJson(response, 200, {
        ...mapInvoice(row),
        paymentProof: await paymentProofForInvoice(row),
        payments: await paymentsForInvoice(row.id, row.company_id),
        lines: await linesForInvoice(row.id),
      });
      return;
    }
    if (request.method !== "POST" || invoiceId == null) {
      sendError(response, 405, "Method tidak didukung.");
      return;
    }

    const body = request.body ?? {};
    const key = idempotencyKey(request, body);
    if (!key || key.length < 8 || key.length > 160) {
      sendError(response, 400, "Idempotency-Key wajib diisi (8-160 karakter).");
      return;
    }
    const result = await withTransaction(async (db) => {
      // Lock and authorize the invoice before any payment details can be replayed.
      const invoice = await loadInvoice(invoiceId, user, { db, forUpdate: true });
      const requestedMethod = text(body.paymentMethod, "portal_manual");
      await db("select pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
      const existing = await db(
        `select id, ref_kind, ref_id, ref_doc_number, amount, status, provider, company_id, raw,
                provider_order_id, provider_merchant_trade_no, payment_method,
                payment_url, expired_at, paid_at, created_at, updated_at
           from public.payments
          where ref_kind = 'sales'
            and provider_merchant_trade_no = $1
          limit 1`,
        [key],
      );
      if (existing.rows[0]) {
        requirePaymentCompanyMatch(existing.rows[0], invoice);
        if (!isPortalManualPayment(existing.rows[0])) fail(409, "Idempotency-Key terhubung ke pembayaran gateway; gunakan jalur provider.");
        validatePaymentReplay(existing.rows[0], { invoiceId: invoice.id, requestedAmount: body.amount, requestedMethod });
        // A replay of an active reservation or paid receipt must not certify
        // an invoice whose AR ledger has drifted since the original request.
        // Invoice-first locking is shared with the upstream finance writer.
        if (["pending", "paid"].includes(existing.rows[0].status)) {
          await rejectRefundedReplay(db,existing.rows[0].id);
          invoiceBalance(invoice, await loadPaymentTotals(db, invoice.id, invoice.company_id));
        }
        return { payment: mapPayment(existing.rows[0]), replayed: true };
      }

      if (!INVOICEABLE_STATUSES.has(invoice.status)) {
        fail(409, "Order belum selesai atau tidak dapat dibayar.");
      }
      const balance = invoiceBalance(invoice, await loadPaymentTotals(db, invoice.id, invoice.company_id));
      const amount = centsAsDecimal(reserveInvoiceAmount(balance, body.amount));
      const payment = await db(
        `insert into public.payments
          (ref_kind, ref_id, ref_doc_number, amount, status, provider,
           provider_order_id, provider_merchant_trade_no, payment_method, raw, company_id)
         values ('sales', $1, $2, $3, 'pending', 'paylabs', $4, $5, $6, $7::jsonb, $8)
         returning id, ref_kind, ref_id, ref_doc_number, amount, status, provider,
                   provider_order_id, provider_merchant_trade_no, payment_method,
                   payment_url, expired_at, paid_at, created_at, updated_at`,
        [
          invoice.id,
          invoice.doc_number,
          amount,
          `portal-${invoice.id}-${key}`,
          key,
          requestedMethod,
          JSON.stringify({ source: "customer_portal", idempotencyKey: key }),
          invoice.company_id,
        ],
      );
      await writeBillingActivity(db, {
        user,
        action: "sales_payment_submitted",
        invoice,
        newValue: { paymentId: payment.rows[0].id, amount: Number(amount), status: "pending" },
        deduplicationKey: `sales-payment-submitted:${payment.rows[0].id}`,
        description: `Payment customer untuk invoice ${invoice.invoice_number ?? invoice.doc_number} dibuat.`,
      });
      await notifyInvoiceAdmins(db, invoice, {
        eventKey: `sales-payment:${payment.rows[0].id}:submitted`,
        type: "sales_payment_submitted",
        title: "Payment customer masuk",
        message: `Customer mengajukan payment untuk invoice ${invoice.invoice_number ?? invoice.doc_number}.`,
        payload: { paymentId: payment.rows[0].id, paymentStatus: "pending", amount: Number(amount) },
      });
      return { payment: mapPayment(payment.rows[0]), replayed: false };
    });
    sendJson(response, result.replayed ? 200 : 201, result);
  } catch (error) {
    if (error.statusCode) sendError(response, error.statusCode, error.message);
    else throw error;
  }
}

export async function handleAdminInvoices({ request, response, user, sendJson, sendError, invoiceId = null }) {
  if (request.method === "GET" && invoiceId == null) {
    sendJson(response, 200, { items: await listInvoices(user, { admin: true }) });
    return;
  }
  if (request.method === "GET" && invoiceId != null) {
    const row = await loadInvoice(invoiceId, user, { admin: true });
    sendJson(response, 200, {
      ...mapInvoice(row),
      paymentProof: await paymentProofForInvoice(row),
      payments: await paymentsForInvoice(row.id, row.company_id),
      lines: await linesForInvoice(row.id),
    });
    return;
  }
  if (request.method !== "POST" || invoiceId == null) {
    sendError(response, 405, "Method tidak didukung.");
    return;
  }
  const action = text(request.body?.action);
  if (action !== "mark_invoiced") {
    sendError(response, 400, "Action invoice tidak didukung.");
    return;
  }
  const result = await withTransaction(async (db) => {
    const row = await loadInvoice(invoiceId, user, { db, admin: true, forUpdate: true });
    if (row.invoice_status === "invoiced") return mapInvoice(row);
    if (!INVOICEABLE_STATUSES.has(row.status)) {
      fail(409, "Hanya order confirmed/done yang dapat diterbitkan invoice.");
    }
    const updated = await db(
      `update public.sales_documents
          set invoice_status = 'invoiced',
              invoice_number = coalesce(invoice_number, 'INV-' || doc_number),
              invoice_date = coalesce(invoice_date, current_date),
              due_date = coalesce(due_date, current_date + coalesce(payment_term_days, 30)),
              updated_at = now()
        where id = $1
        returning ${INVOICE_COLUMNS}`,
      [row.id],
    );
    const mapped = mapInvoice(updated.rows[0]);
    await writeBillingActivity(db, {
      user,
      action: "sales_invoice_issued",
      invoice: updated.rows[0],
      oldValue: { invoiceStatus: row.invoice_status },
      newValue: { invoiceStatus: "invoiced", invoiceNumber: mapped.invoiceNumber },
      deduplicationKey: `sales-invoice-issued:${row.id}`,
      description: `Invoice ${mapped.invoiceNumber} diterbitkan untuk order ${row.doc_number}.`,
    });
    await notifyInvoiceCustomers(db, updated.rows[0], {
      eventKey: `sales-invoice:${row.id}:invoiced`,
      type: "sales_invoice_issued",
      title: "Invoice diterbitkan",
      message: `Invoice ${mapped.invoiceNumber} sudah tersedia untuk dibayar.`,
      payload: { invoiceStatus: "invoiced" },
    });
      await notifyInvoiceAdmins(db, updated.rows[0], {
        eventKey: `sales-invoice:${row.id}:invoiced`,
        type: "sales_invoice_issued",
        title: "Invoice diterbitkan",
        message: `Invoice ${mapped.invoiceNumber} diterbitkan dan menunggu pembayaran customer.`,
        payload: { invoiceStatus: "invoiced" },
      });
    return mapped;
  });
  sendJson(response, 200, result);
}

export async function handleAdminPayments({ request, response, user, sendJson, sendError, paymentId = null }) {
  if (request.method === "GET" && paymentId == null) {
    const installed=await hasRefundLedger(query);
    const result = await query(
      `select p.id, p.ref_kind, p.ref_id, p.ref_doc_number, p.amount, p.status, p.provider,
              p.provider_order_id, p.provider_merchant_trade_no, p.payment_method,
              p.payment_url, p.expired_at, p.paid_at, p.created_at, p.updated_at,
              s.invoice_number, s.customer_name, s.payment_status as document_payment_status,
              s.id is null as reconciliation_required
              ${installed?",r.amount as refund_amount":""}
         from public.payments p
         ${installed?"left join public.customer_portal_payment_refunds r on r.payment_id=p.id and r.company_id=p.company_id and r.sales_document_id=p.ref_id":""}
         left join public.sales_documents s on s.id = p.ref_id and p.ref_kind = 'sales'
           and s.company_id is not distinct from p.company_id
        where p.ref_kind = 'sales'
        order by p.created_at desc, p.id desc
        limit 500`,
    );
    sendJson(response, 200, { items: result.rows.map((row) => ({ ...mapPayment(row), invoiceNumber: row.invoice_number, customerName: row.customer_name, documentPaymentStatus: row.document_payment_status, reconciliationRequired: row.reconciliation_required })) });
    return;
  }
  if (request.method !== "POST" || paymentId == null) {
    sendError(response, 405, "Method tidak didukung.");
    return;
  }
  const nextStatus = text(request.body?.status);
  if (!ADMIN_PAYMENT_STATUSES.has(nextStatus)) {
    sendError(response, 400, "Status pembayaran tidak didukung.");
    return;
  }
  const result = await withTransaction(async (db) => {
    const id = integer(paymentId, "Payment");
    const ref = await db("select ref_id from public.payments where id = $1 and ref_kind = 'sales'", [id]);
    if (!ref.rows[0]) fail(404, "Payment tidak ditemukan.");
    const invoice = await loadInvoice(ref.rows[0].ref_id, user, { db, admin: true, forUpdate: true });
    const paymentResult = await db(
      `select p.id, p.ref_kind, p.ref_id, p.ref_doc_number, p.amount, p.status, p.provider, p.company_id, p.raw,
              p.provider_order_id, p.provider_merchant_trade_no, p.payment_method,
              p.payment_url, p.expired_at, p.paid_at, p.created_at, p.updated_at
         from public.payments p
        where p.id = $1 and p.ref_kind = 'sales' and p.ref_id = $2
        for update`,
      [id, invoice.id],
    );
    const payment = paymentResult.rows[0];
    if (!payment) fail(404, "Payment tidak ditemukan.");
    requirePaymentCompanyMatch(payment, invoice);
    if (payment.status === nextStatus) {
      // A paid replay is not evidence of reconciled receivables. Do not
      // certify historical drift or silently rewrite invoice totals.
      if (nextStatus === "paid") {
        await rejectRefundedReplay(db,payment.id);
        invoiceBalance(invoice, await loadPaymentTotals(db, invoice.id, invoice.company_id));
      }
      return { payment: mapPayment(payment), invoice: null, replayed: true };
    }
    if (!isPortalManualPayment(payment)) fail(409, "Perubahan pembayaran gateway harus melalui jalur Finance/provider yang berwenang.");
    if (payment.status === "paid" && nextStatus !== "paid") {
      fail(409, "Payment paid tidak dapat dibatalkan melalui portal.");
    }
    if (!PAYMENT_TRANSITIONS[payment.status]?.has(nextStatus)) {
      fail(409, `Payment ${payment.status} tidak dapat diubah menjadi ${nextStatus}.`);
    }
    let confirmation = null;
    if (nextStatus === "paid") {
      if (invoice.invoice_status !== "invoiced" || !INVOICEABLE_STATUSES.has(invoice.status)) {
        fail(409, "Invoice belum diterbitkan atau tidak dapat dibayar.");
      }
      const balance = invoiceBalance(invoice, await loadPaymentTotals(db, invoice.id, invoice.company_id));
      confirmation = confirmInvoiceAmount(balance, payment.amount);
    }
    const updatedPayment = await db(
      `update public.payments
          set status = $2::payment_status,
              paid_at = case when $2 = 'paid' then coalesce(paid_at, now()) else paid_at end,
              updated_at = now()
        where id = $1
        returning id, ref_kind, ref_id, ref_doc_number, amount, status, provider,
                  provider_order_id, provider_merchant_trade_no, payment_method,
                  payment_url, expired_at, paid_at, created_at, updated_at`,
      [payment.id, nextStatus],
    );
    let updatedInvoice = invoice;
    if (confirmation) {
      const amount = centsAsDecimal(confirmation.paid);
      const updated = await db(
        `update public.sales_documents
            set amount_paid = $2,
                payment_status = $3::sales_payment_status,
                updated_at = now()
          where id = $1
          returning ${INVOICE_COLUMNS}`,
        [invoice.id, amount, confirmation.status],
      );
      updatedInvoice = updated.rows[0];
      if (!updatedInvoice) fail(409, "Invoice tidak dapat diperbarui.");
    }
    const amountPaid = Number(updatedInvoice.amount_paid ?? 0);
    await writeBillingActivity(db, {
      user,
      action: "sales_payment_status_changed",
      invoice,
      oldValue: { paymentId: payment.id, status: payment.status },
      newValue: { paymentId: payment.id, status: nextStatus, amountPaid },
      deduplicationKey: `sales-payment-status:${payment.id}:${nextStatus}`,
      description: `Payment ${payment.id} untuk invoice ${invoice.invoice_number ?? invoice.doc_number} berstatus ${nextStatus}.`,
    });
    await notifyInvoiceCustomers(db, updatedInvoice, {
      eventKey: `sales-payment:${payment.id}:${nextStatus}`,
      type: "sales_payment_status_changed",
      title: nextStatus === "paid" ? "Pembayaran dikonfirmasi" : "Status pembayaran diperbarui",
      message: nextStatus === "paid"
        ? `Pembayaran invoice ${invoice.invoice_number ?? invoice.doc_number} sudah dikonfirmasi.`
        : `Status pembayaran invoice ${invoice.invoice_number ?? invoice.doc_number}: ${nextStatus}.`,
      payload: { paymentId: payment.id, paymentStatus: nextStatus, amountPaid },
    });
      await notifyInvoiceAdmins(db, updatedInvoice, {
        eventKey: `sales-payment:${payment.id}:${nextStatus}`,
        type: "sales_payment_status_changed",
        title: "Status payment berubah",
        message: `Payment ${payment.id} untuk invoice ${invoice.invoice_number ?? invoice.doc_number} berstatus ${nextStatus}.`,
        payload: { paymentId: payment.id, paymentStatus: nextStatus, amountPaid },
      });
    return {
      payment: mapPayment(updatedPayment.rows[0]),
      invoice: mapInvoice(updatedInvoice),
      replayed: false,
    };
  });
  sendJson(response, 200, result);
}

export async function handleCustomerPayments({ request, response, user, sendJson, sendError }) {
  if (request.method !== "GET") {
    sendError(response, 405, "Method tidak didukung.");
    return;
  }
  const companyIds = await accessibleCompanyIds(user);
  const installed=await hasRefundLedger(query);
  const result = await query(
    `select p.id, p.ref_kind, p.ref_id, p.ref_doc_number, p.amount, p.status, p.provider,
            p.provider_order_id, p.provider_merchant_trade_no, p.payment_method,
            p.payment_url, p.expired_at, p.paid_at, p.created_at, p.updated_at
            ${installed?",r.amount as refund_amount":""}
       from public.payments p
       ${installed?"left join public.customer_portal_payment_refunds r on r.payment_id=p.id and r.company_id=p.company_id and r.sales_document_id=p.ref_id":""}
       join public.sales_documents s on s.id = p.ref_id and p.ref_kind = 'sales'
      where s.invoice_status = 'invoiced'
        and p.company_id is not distinct from s.company_id
        and ${tenantScopeSql({ alias: "s", owner: "customer_id", companyParam: 2 })}
      order by p.created_at desc, p.id desc
      limit 200`,
    [user.id, companyIds],
  );
  sendJson(response, 200, { items: result.rows.map(mapPayment) });
}