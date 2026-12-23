import { tenantScopeSql } from "./tenant-scope.mjs";
import { pool, query } from "./db.mjs";
import { moneyCents, centsAsDecimal, invoiceBalance, reserveInvoiceAmount, confirmInvoiceAmount, validatePaymentReplay, isPortalManualPayment } from "./billing-money.mjs";
import { signedPaymentProofUrl } from "./storage.mjs";
import { openDevCompanyInvoiceWriter } from "./dev-customer-invoice-scoped-client.mjs";
import {
  invoiceReviewSnapshotRequired,readInvoiceOwnerReviewSnapshot,invoiceOwnerReviewDigest,
} from "./dev-invoice-owner-review-snapshot.mjs";
import {assertInvoiceReviewChallengeMatchesSource} from "./dev-bizportal-invoice-attestation.mjs";
import {lockInvoiceTaxSourceRows} from "./dev-invoice-tax-source-rowlock.mjs";
import { isAutomaticInvoiceDevEnabled, isAutomaticInvoiceCompanyAllowed, isEmailOtpAuthenticatedAdmin, isAutomaticInvoicePilotInvoice } from "./dev-auto-invoice-policy.mjs";

import { requireDirectCompanyInvoiceWriterSession } from "./dev-customer-invoice-writer-session-guard.mjs";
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

async function withTransaction(work, {verifyCustomerInvoiceAr = false, connect = null, consistentRead = false} = {}) {
  const client = connect ? await connect() : await pool.connect();
  try {
    // A billing projection spans several queries. Bind the read to one MVCC
    // snapshot so a concurrent adjustment commit cannot mix two versions.
    // Keep the existing admin authorization row locks and all write paths.
    await client.query(consistentRead ? "begin isolation level repeatable read" : "begin");
    // The owner receives the same in-process PostgreSQL client. This is
    // not an HTTP call or a separate pool connection, so commit/rollback
    // of Sales Invoice, journal and AR remains one transaction boundary.
    const result = await work((sql, values) => client.query(sql, values), client);
    if (verifyCustomerInvoiceAr &&
        process.env.CUSTOMER_PORTAL_ATOMIC_ACCOUNTING_POST_DEV === "true" &&
        process.env.CUSTOMER_PORTAL_REQUIRE_POSTED_AR_EVIDENCE_DEV === "true" &&
        process.env.APP_ENV?.trim().toLowerCase() === "development") {
      // The existing CST-DEV AR source/lines/journal constraint triggers are
      // DEFERRABLE INITIALLY DEFERRED. Flushing them here proves the *actual*
      // pre-commit financial invariants before acknowledging Invoice success.
      // Any trigger error still causes withTransaction() to ROLLBACK. Never
      // run the flush for the legacy feature-OFF path or production.
      await client.query(
        "set constraints customer_ar_journal_source_dev, " +
        "customer_ar_journal_lines_dev, customer_ar_sales_source_dev immediate",
      );
      // These original deferred triggers are projections. They do not
      // necessarily raise when the source is absent. Require the actual
      // company-scoped persisted AR projection BEFORE COMMIT, backed by the
      // exact posted journal (and never by a free-form caller flag).
      const companyId = Number(result?.companyId);
      const invoiceId = Number(result?.id);
      if (![1,3].includes(companyId) ||
          !Number.isSafeInteger(invoiceId) || invoiceId <= 0) {
        fail(422, "Invoice tanpa identitas perusahaan untuk verifikasi AR.");
      }
      const arResult = await client.query(
        `select a.gl_entry_id,a.gross_amount,a.paid_amount,a.outstanding_amount
           from public.ar_subledger a
           join public.accounting_entries e
             on e.id=a.gl_entry_id and e.company_id=a.company_id
            and e.source='sales_invoice' and e.source_id=a.invoice_id
            and e.status='posted' and not e.is_voided and not e.is_reversed
          where a.company_id=$1 and a.invoice_id=$2
            and a.invoice_number=$3
            and a.notes='bizportal:customer-ar-source:v1'
            and a.status <> 'STALE'
          limit 2`,
        [companyId, invoiceId, result.invoiceNumber],
      );
      const ar = arResult.rows[0];
      const cents = (value) => Math.round(Number(value) * 100);
      if (arResult.rows.length !== 1 || !ar?.gl_entry_id ||
          cents(ar.gross_amount) !== cents(result.grandTotal) ||
          cents(ar.paid_amount) !== cents(result.amountPaid) ||
          cents(ar.outstanding_amount) !== cents(result.outstanding)) {
        fail(422, "AR setelah constraint trigger belum cocok dengan Invoice dan jurnal.");
      }
    }
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    if (connect) {
      // A failed socket close after COMMIT must not report a committed
      // financial transaction as failed; the replay gate remains canonical.
      try { await client.end(); } catch {}
    } else client.release();
  }
}

// PostgreSQL REPEATABLE READ with existing FOR SHARE locks can reject a
// concurrently updated row (40001). Retry only these read-only operations,
// never the write transaction or external side effects.
async function withBillingReadSnapshot(work) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await withTransaction(work, {consistentRead: true});
    } catch (error) {
      if (error?.code !== "40001") throw error;
      if (attempt === 3) fail(409, "Data invoice berubah bersamaan; muat ulang untuk rekonsiliasi.");
    }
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
  if (row.refund_count != null && Number(row.refund_count)>0) {
    if (Number(row.refund_bad)!==0 || row.status!=="paid" ||
        moneyCents(row.refund_amount,{database:true,positive:true})>moneyCents(row.amount,{database:true,positive:true}))
      fail(409,"Refund pembayaran perlu rekonsiliasi.");
  }
  return {
    id: Number(row.id),
    refKind: row.ref_kind,
    refId: Number(row.ref_id),
    refDocNumber: row.ref_doc_number,
    amount: Number(row.amount ?? 0),
    status: row.status,
    refundStatus: Number(row.refund_amount ?? 0)>0 ? (Number(row.refund_amount)===Number(row.amount)?"refunded":"partially_refunded") : null,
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
  if(row.status==='cancelled')return 'cancelled';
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
    creditNoteAmount: Number(row.credit_amount ?? 0),
    netInvoiceAmount: Number(row.grand_total ?? 0)-Number(row.credit_amount ?? 0),
    outstanding: row.status==='cancelled'&&Number(row.amount_paid??0)===0&&Number(row.credit_amount??0)===0?0:Math.max(0, Number(row.grand_total ?? 0) - Number(row.credit_amount ?? 0) - Number(row.amount_paid ?? 0)),
    reconciliationRequired: row.status==='cancelled'&&(Number(row.amount_paid??0)!==0||Number(row.credit_amount??0)!==0),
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
  issuerPortalId = null,
}) {
  return notifyAdmins(db, {
    eventKey,
    type,
    title,
    message,
    // New Invoice: only the company-validated issuing Portal Admin.
    // Payments: resolve canonical active Owner / explicitly scoped staff
    // under company-bound data, never broadcast to all Portal Admins.
    ...(issuerPortalId == null
      ? { scopeCompanyId: invoice?.company_id }
      : { explicitAdminIds: [issuerPortalId] }),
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

async function attachCreditNotes(db,rows) {
  if(!rows.length||!(await db("select to_regclass('public.customer_portal_credit_notes') is not null as installed")).rows[0].installed)return rows;
  const c=await db("select sales_document_id,company_id,sum(amount) amount,count(*) filter(where amount is null or amount<=0 or amount<>trunc(amount,2) or journal_entry_id is null) bad from public.customer_portal_credit_notes where sales_document_id=any($1::int[]) group by sales_document_id,company_id",[rows.map(r=>r.id)]);
  for(const r of rows){
    const n=c.rows.filter(x=>x.sales_document_id===r.id);
    if(n.some(x=>x.company_id!==r.company_id||Number(x.bad)!==0)||n.length>1||(n.length && moneyCents(n[0].amount,{database:true,positive:true})>moneyCents(r.grand_total,{database:true})))fail(409,"Credit note perlu rekonsiliasi.");
    r.credit_amount=n[0]?.amount??0;
  }
  return rows;
}

// The central ledger is optional on legacy DEV. Validate only invoices with
// adjustments, without changing legacy unadjusted/proof-submitted states.
// Check both refund links: a wrong invoice reference or an orphan payment
// must not disappear from a filtered refund aggregate.
async function validateAdjustmentRead(db, rows) {
  if(!rows.length)return rows;
  const ids=rows.map(r=>r.id);
  const affected=new Set(rows.filter(r=>Number(r.credit_amount??0)>0).map(r=>r.id));
  if(await hasRefundLedger(db)){
    const refunds=await db(`select x.sales_document_id,p.ref_id,
      (p.id is null or p.ref_kind is distinct from 'sales' or
       p.ref_id is distinct from x.sales_document_id or p.company_id is distinct from x.company_id) as bad
      from public.customer_portal_payment_refunds x left join public.payments p on p.id=x.payment_id
      where x.sales_document_id=any($1::int[]) or (p.ref_kind='sales' and p.ref_id=any($1::int[]))`,[ids]);
    if(refunds.rows.some(r=>r.bad))fail(409,"Refund pembayaran perlu rekonsiliasi.");
    for(const refund of refunds.rows)affected.add(refund.ref_id);
  }
  for(const row of rows)if(affected.has(row.id))
    invoiceBalance(row,await loadPaymentTotals(db,row.id,row.company_id));
  return rows;
}
async function attachReadAdjustments(db, rows) {
  return validateAdjustmentRead(db,await attachCreditNotes(db,rows));
}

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
    return (await attachCreditNotes(db,result.rows))[0];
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
  return (await attachCreditNotes(db,result.rows))[0];
}

async function listInvoices(user, { admin = false } = {}) {
  if (admin) {
    return withBillingReadSnapshot(async (db) => {
      const companies = await authorizedAdminPaymentCompanies(db,user);
      const result = await db(
        `select ${INVOICE_COLUMNS}
           from public.sales_documents
          where invoice_status in ('to_invoice', 'invoiced')
            and company_id=any($1::int[])
          order by created_at desc
          limit 500`,
        [companies],
      );
      return (await attachReadAdjustments(db,result.rows)).map(mapInvoice);
    });
  }

  return withBillingReadSnapshot(async (db) => {
    const companyIds = await accessibleCompanyIds(user, db);
    const result = await db(
      `select ${INVOICE_COLUMNS}
         from public.sales_documents
        where invoice_status = 'invoiced'
          and ${tenantScopeSql({ owner: "customer_id", companyParam: 2 })}
        order by created_at desc
        limit 100`,
      [user.id, companyIds],
    );
    return (await attachReadAdjustments(db,result.rows)).map(mapInvoice);
  });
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
async function withCreditTotals(db,invoiceId,companyId,totals){
  if((await db("select to_regclass('public.customer_portal_credit_notes') is not null as installed")).rows[0].installed){
    const c=(await db("select coalesce(sum(amount),0) credit_notes,count(*) filter(where company_id is distinct from $2 or amount is null or amount<=0 or amount<>trunc(amount,2) or journal_entry_id is null) bad from public.customer_portal_credit_notes where sales_document_id=$1",[invoiceId,companyId])).rows[0];
    totals.credit_notes=c.credit_notes;totals.invalid_amounts=String(Number(totals.invalid_amounts)+Number(c.bad));
  }
  return totals;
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
    return await withCreditTotals(db,invoiceId,companyId,legacy.rows[0]);
  }
  const result=await db(
    `select coalesce(sum(p.amount) filter (where p.status = 'paid'), 0) - coalesce(sum(r.refunded),0) as paid,
            coalesce(sum(p.amount) filter (where p.status = 'pending'), 0) as reserved,
            count(*) filter (where (p.status in ('paid', 'pending') and
              (p.amount is null or p.amount <= 0 or p.amount <> trunc(p.amount::numeric, 2)
                or p.company_id is distinct from $2))
              or r.bad>0 or (r.refunded>0 and (p.status is distinct from 'paid' or r.refunded>p.amount))) as invalid_amounts
       from public.payments p
       left join lateral (select coalesce(sum(x.amount),0) refunded,count(*) filter(where x.company_id is distinct from $2 or x.sales_document_id is distinct from $1 or x.amount is null or x.amount<=0 or x.amount<>trunc(x.amount,2) or x.journal_entry_id is null) bad from public.customer_portal_payment_refunds x where x.payment_id=p.id) r on true
      where p.ref_kind = 'sales' and p.ref_id = $1`,[invoiceId,companyId]);
  return await withCreditTotals(db,invoiceId,companyId,result.rows[0]);
}

const refundReadColumns=",r.amount as refund_amount,r.n as refund_count,r.bad as refund_bad";
const refundReadJoin=`left join lateral (select sum(x.amount) amount,count(*) n,
  count(*) filter(where x.company_id is distinct from p.company_id or
    x.sales_document_id is distinct from p.ref_id or x.amount is null or x.amount<=0 or
    x.amount<>trunc(x.amount,2) or x.journal_entry_id is null) bad
  from public.customer_portal_payment_refunds x where x.payment_id=p.id) r on true`;

async function paymentsForInvoice(id, companyId, db = query) {
  const installed=await hasRefundLedger(db);
  const result = await db(
    `select p.id,p.ref_kind,p.ref_id,p.ref_doc_number,p.amount,p.status,p.provider,
            p.provider_order_id,p.provider_merchant_trade_no,p.payment_method,
            p.payment_url,p.expired_at,p.paid_at,p.created_at,p.updated_at
            ${installed?refundReadColumns:""}
       from public.payments p
       ${installed?refundReadJoin:""}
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
    if (user?.role !== "customer") fail(403,"Akses billing pelanggan diperlukan.");
    if (request.method === "GET" && invoiceId == null) {
      sendJson(response, 200, await listInvoices(user));
      return;
    }
    if (request.method === "GET" && invoiceId != null) {
      const detail = await withBillingReadSnapshot(async (db) => {
        const row = await loadInvoice(invoiceId, user, {db});
        await validateAdjustmentRead(db,[row]);
        return {
          row,
          payments: await paymentsForInvoice(row.id, row.company_id, db),
          lines: await linesForInvoice(row.id, db),
        };
      });
      sendJson(response, 200, {
        ...mapInvoice(detail.row),
        paymentProof: await paymentProofForInvoice(detail.row),
        payments: detail.payments,
        lines: detail.lines,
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
      if(invoice.status==='cancelled')fail(409,"Invoice dibatalkan dan tidak dapat dibayar.");
      const requestedMethod = text(body.paymentMethod, "portal_manual");
      await requireCentralFinanceSchema(db);
      if(process.env.CUSTOMER_PORTAL_FINANCE_MODE==="central" && (invoice.company_id!==1 || requestedMethod!=="portal_manual" || invoice.invoice_status!=="invoiced")) fail(409,"Invoice atau metode Finance tidak valid.");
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

// Reuse the existing CST-DEV AR issuer's exact posted-journal evidence view.
// This is not an accounting writer: it checks the source inside the same
// transaction and refuses to commit an unproven newly issued invoice.
// The opt-in is OFF by default and cannot be used outside development.
async function requirePostedCustomerArEvidence(db, invoice) {
  if (process.env.CUSTOMER_PORTAL_REQUIRE_POSTED_AR_EVIDENCE_DEV !== "true") return;
  if (process.env.APP_ENV?.trim().toLowerCase() !== "development") {
    fail(503, "Verifikasi jurnal Invoice hanya tersedia pada DEV.");
  }
  const companyId = Number(invoice?.company_id);
  if (![1, 3].includes(companyId) ||
      !Number.isSafeInteger(Number(invoice?.id)) ||
      !invoice?.invoice_number?.trim() ||
      !invoice?.invoice_date ||
      !invoice?.due_date) {
    fail(422, "Invoice belum memiliki identitas perusahaan, nomor, dan tanggal yang valid.");
  }
  // The SECURITY INVOKER/BARRIER view already proves exact company,
  // unique invoice number, posted balanced sales journal and receivable,
  // source identity, non-reversed source, and payment bounds.
  // Do not duplicate its accounting logic in Customer Portal.
  const evidence = await db(
    `select invoice_id
       from public.bizportal_customer_ar_source_evidence_dev
      where company_id = $1 and invoice_id = $2
      limit 2`,
    [companyId, invoice.id],
  );
  if (evidence.rows.length !== 1 ||
      Number(evidence.rows[0].invoice_id) !== Number(invoice.id)) {
    fail(422, "Invoice belum dapat diterbitkan: bukti jurnal penjualan posted belum lengkap.");
  }
}

// This is a transaction-bound integration seam to the EXISTING Accounting owner,
// not a journal writer. OFF by default. The owner must be passed by trusted
// server code, never taken from the HTTP request, and must use the exact same
// query transaction for all posting statements (no independent connection,
// background task, outbox, or uncommitted success response).
// The existing Portal admin login is not a BizPortal Super Admin login.
// Before invoking the original Accounting owner, independently reread the
// ACTIVE canonical BizPortal identity in the SAME PostgreSQL transaction.
// Never trust a role/email supplied by an HTTP body or an unverified JWT claim.
// A lock prevents role revocation or deactivation from racing this issuance.
// The Portal Admin who requests issuance is DISTINCT from the BizPortal
// Owner/Super Admin who signs one OTP approval. Both identities are checked
// and row-locked on the SAME dedicated company RLS client until COMMIT.
// A Portal Admin must also have an active, explicit BizPortal company scope;
// a generic Portal Admin role or self-selected customer membership is not enough.
async function requireCanonicalSalesInvoiceIssuer(db, portalUser, companyId) {
  const email = typeof portalUser?.email === "string" ? portalUser.email.trim() : "";
  if (portalUser?.role !== "admin" || !email || ![1, 3].includes(companyId)) {
    fail(403, "Admin penerbit tidak memiliki penugasan perusahaan yang sah.");
  }
  const result = await db(
    `select id, role, system_role, status, is_active, company_id
       from public.users
      where lower(trim(email))=lower(trim($1))
        and status='active'
        and is_active is true
        and (
          (role='admin' and company_id=$2)
          or (role='super_admin' and system_role='super_admin'
              and (company_id is null or company_id=$2))
        )
      limit 2
      for share`,
    [email,companyId],
  );
  if (result.rows.length !== 1 || !result.rows[0].id) {
    fail(403, "Penugasan perusahaan Admin penerbit tidak aktif atau tidak unik.");
  }
  const issuer = result.rows[0];
  if (issuer.status !== "active" || issuer.is_active !== true ||
      !(
        (issuer.role === "admin" && Number(issuer.company_id) === companyId) ||
        (issuer.role === "super_admin" && issuer.system_role === "super_admin" &&
          (issuer.company_id == null || Number(issuer.company_id) === companyId))
      )) {
    fail(403, "Admin penerbit tidak diizinkan untuk perusahaan Invoice ini.");
  }
  return String(issuer.id);
}

// Approval identity comes ONLY from the verified Ed25519 BizPortal proof.
// Never look up or authorize an owner from the Portal issuer email or HTTP
// fields. The canonical active role/tenant must still match the signed actor.
async function requireCanonicalSalesInvoiceOwner(db, verifiedApproval, companyId) {
  const actorId = typeof verifiedApproval?.actorId === "string"
    ? verifiedApproval.actorId.trim() : "";
  const email = typeof verifiedApproval?.email === "string"
    ? verifiedApproval.email.trim().toLowerCase() : "";
  if (!actorId || !email || ![1,3].includes(companyId)) {
    fail(403, "Identitas persetujuan Owner/Super Admin tidak valid.");
  }
  const matches = await db(
    `select id, email, role, system_role, status, is_active, company_id
       from public.users
      where id=$1 and lower(trim(email))=lower(trim($2))
        and role='super_admin'
        and system_role='super_admin'
        and status='active'
        and is_active is true
        and (company_id is null or company_id=$3)
      limit 2
      for share`,
    [actorId, email, companyId],
  );
  if (matches.rows.length !== 1) {
    fail(403, "Identitas Owner/Super Admin tidak aktif, tidak unik, atau lintas perusahaan.");
  }
  const owner = matches.rows[0];
  if (String(owner.id) !== actorId ||
      typeof owner.email !== "string" ||
      owner.email.trim().toLowerCase() !== email ||
      owner.role !== "super_admin" || owner.system_role !== "super_admin" ||
      owner.status !== "active" || owner.is_active !== true ||
      (owner.company_id != null && Number(owner.company_id) !== companyId)) {
    fail(403, "Persetujuan Owner/Super Admin tidak berwenang untuk Invoice.");
  }
  return actorId;
}

async function requireAtomicSalesInvoicePosting(db, invoice, canonicalActorId, postWithClient, transactionClient) {
  if (process.env.CUSTOMER_PORTAL_ATOMIC_ACCOUNTING_POST_DEV !== "true") return;
  if (process.env.APP_ENV?.trim().toLowerCase() !== "development" ||
      process.env.CUSTOMER_PORTAL_REQUIRE_POSTED_AR_EVIDENCE_DEV !== "true") {
    fail(503, "Jalur posting Invoice atomik belum diaktifkan secara aman.");
  }
  const companyId = Number(invoice?.company_id);
  const sourceId = Number(invoice?.id);
  const total = Number(invoice?.grand_total);
  if (![1, 3].includes(companyId) || !Number.isSafeInteger(sourceId) || sourceId <= 0 ||
      !Number.isFinite(total) || total <= 0 ||
      !invoice?.invoice_number?.trim() || !invoice?.invoice_date || !invoice?.due_date) {
    fail(422, "Identitas Invoice atau perusahaan untuk posting tidak valid.");
  }
  if (typeof postWithClient !== "function" ||
      !transactionClient || typeof transactionClient.query !== "function") {
    fail(503, "Pemilik posting jurnal Accounting DEV belum tersambung.");
  }
  // Reuse one legitimate company-scoped posting owner; never implement
  // journal INSERT/UPDATE SQL here. It must post inside this db transaction.
  let receipt;
  try {
    receipt = await postWithClient({
      query: db,
      transactionClient,
      companyId,
      source: "sales_invoice",
      sourceId,
      invoice,
      actorId: canonicalActorId,
    });
  } catch (error) {
    // Nonzero PPN is intentionally unsupported by the existing engine v1.
    // Return a clear business rejection rather than a generic HTTP 500.
    // The surrounding transaction still rolls back every invoice mutation.
    if (typeof error?.message === "string" &&
        error.message.startsWith("DEV_SALES_POSTING_TAX_")) {
      // This also covers invalid/missing company tax config under the
      // separately gated DEV PPN candidate. Never expose internal account IDs.
      fail(422, "Posting PPN ditolak: konfigurasi atau perhitungan pajak belum tervalidasi.");
    }
    throw error;
  }
  const entryId = Number(receipt?.entryId);
  if (receipt?.posted !== true || !Number.isSafeInteger(entryId) || entryId <= 0) {
    fail(422, "Jurnal penjualan belum berhasil di-posting.");
  }
  // Treat a returned success from the owner as a claim until verified against
  // the SAME database transaction, with exactly one posted, balanced
  // same-company journal and the configured Sales journal.
  const check = await db(
    `select e.id,e.company_id,e.source::text as source,e.source_id,
            e.status::text as status,e.total_debit,e.total_credit,
            e.is_voided,e.is_reversed,
            j.company_id as journal_company,
            (select count(*)::int from public.accounting_entries x
              where x.source='sales_invoice' and x.source_id=$2 and x.company_id=$3
                and not x.is_voided and not x.is_reversed) as source_count,
            (select count(*)::int from public.accounting_entry_lines l
              where l.entry_id=e.id) as line_count,
            (select coalesce(sum(l.debit),0) from public.accounting_entry_lines l
              where l.entry_id=e.id) as lines_debit,
            (select coalesce(sum(l.credit),0) from public.accounting_entry_lines l
              where l.entry_id=e.id) as lines_credit
       from public.accounting_entries e
       join public.accounting_journals j on j.id=e.journal_id
         and j.company_id=e.company_id and j.is_active
       join public.accounting_settings cfg on cfg.company_id=e.company_id
         and cfg.sales_journal_id=e.journal_id
      where e.id=$1 and e.company_id=$3 and e.source='sales_invoice'
        and e.source_id=$2
      limit 2`,
    [entryId, sourceId, companyId],
  );
  if (check.rows.length !== 1) {
    fail(422, "Jurnal penjualan tidak sesuai dengan Invoice yang diterbitkan.");
  }
  const e = check.rows[0];
  const close = (a,b) => Math.abs(Number(a) - Number(b)) < 0.005;
  if (e.status !== "posted" || e.is_voided || e.is_reversed ||
      Number(e.company_id) !== companyId || Number(e.source_id) !== sourceId ||
      Number(e.journal_company) !== companyId ||
      Number(e.source_count) !== 1 || Number(e.line_count) < 2 ||
      !close(e.total_debit, total) || !close(e.total_credit, total) ||
      !close(e.total_debit, e.lines_debit) ||
      !close(e.total_credit, e.lines_credit)) {
    fail(422, "Jurnal penjualan belum seimbang atau tidak memiliki bukti perusahaan yang sah.");
  }
  return { entryId };
}

// The existing original owner performs ALL GL journal writes. This helper
// stores only audit + outbox evidence inside the caller's same PostgreSQL
// transaction. Never fire-and-forget or use a separate connection before
// the outer COMMIT. Outbox delivery happens separately after COMMIT.
async function requireTransactionalSalesInvoiceEvidence(db, invoice, actorId, entryId) {
  const companyId = Number(invoice?.company_id);
  const sourceId = Number(invoice?.id);
  const amount = Number(invoice?.grand_total);
  if (![1, 3].includes(companyId) || !Number.isSafeInteger(sourceId) ||
      sourceId <= 0 || !Number.isSafeInteger(entryId) || entryId <= 0 ||
      typeof actorId !== "string" || !actorId ||
      !Number.isFinite(amount) || amount <= 0 ||
      !invoice?.invoice_number?.startsWith("INV-")) {
    fail(422, "Bukti audit Invoice tidak memiliki identitas transaksi yang sah.");
  }
  // The Invoice source row is already FOR UPDATE-locked by this transaction,
  // so two issuance requests cannot both enqueue for the same Invoice.
  const key = `sales_invoice:${companyId}:${sourceId}:${entryId}`;
  const priorOutbox = await db(
    `select id, payload from public.financial_outbox_events
      where entry_id=$1 and company_id=$2 and event_type='JOURNAL_CREATED'
      order by id limit 2 for update`,
    [entryId, companyId],
  );
  if (priorOutbox.rows.length > 1) {
    fail(422, "Jurnal memiliki lebih dari satu event Accounting: penerbitan ditolak.");
  }
  if (priorOutbox.rows.length === 1) {
    const previous = priorOutbox.rows[0].payload;
    if (previous?.eventType !== "JOURNAL_CREATED" ||
        previous?.sourceType !== "sales_invoice" ||
        Number(previous?.companyId) !== companyId ||
        Number(previous?.sourceId) !== sourceId ||
        Number(previous?.entryId) !== entryId) {
      fail(422, "Event Accounting tidak sesuai identitas Invoice/perusahaan.");
    }
  } else {
    const payload = {
      eventType: "JOURNAL_CREATED", sourceType: "sales_invoice",
      sourceId, companyId, entryId, amount, actor: actorId,
      ref: invoice.invoice_number, dedupeKey: key,
    };
    const saved = await db(
      `insert into public.financial_outbox_events
         (event_type,payload,status,entry_id,company_id)
       values('JOURNAL_CREATED',$1::jsonb,'pending',$2,$3)
       returning id`,
      [JSON.stringify(payload), entryId, companyId],
    );
    if (saved.rows.length !== 1) {
      fail(503, "Event Accounting belum dapat disimpan secara atomik.");
    }
  }

  const audit = await db(
    `select id from public.audit_accounting_events
      where journal_id=$1 and company_id=$2
        and action='SALES_INVOICE_ISSUED' and correlation_id=$3
      order by id limit 2 for update`,
    [entryId, companyId, key],
  );
  if (audit.rows.length !== 0) {
    // A new Invoice must not acquire a second issuance audit.
    fail(422, "Audit penerbitan Invoice sudah tercatat: duplikasi ditolak.");
  }
  const savedAudit = await db(
    `insert into public.audit_accounting_events
       (journal_id,action,company_id,amount,user_id,actor_type,
        correlation_id,change_reason,after_state)
     values($1,'SALES_INVOICE_ISSUED',$2,$3,$4,'SUPER_ADMIN',$5,
            'ATOMIC_INVOICE_JOURNAL_AR',$6::jsonb)
     returning id`,
    [
      entryId, companyId, amount, actorId, key,
      JSON.stringify({
        source: "sales_invoice", invoiceId: sourceId,
        invoiceNumber: invoice.invoice_number, entryId, companyId,
      }),
    ],
  );
  if (savedAudit.rows.length !== 1) {
    fail(503, "Audit Accounting belum dapat disimpan secara atomik.");
  }
  return { entryId, correlationKey: key };
}

// CP-022: central mode must never silently fall back to legacy balances
// if the canonical source/credit/refund migrations are missing or unprotected.
async function requireCentralFinanceSchema(db){
  if(process.env.CUSTOMER_PORTAL_FINANCE_MODE!=="central")return;
  if(process.env.CUSTOMER_PORTAL_ATOMIC_ACCOUNTING_POST_DEV==="true" || process.env.CUSTOMER_PORTAL_REQUIRE_POSTED_AR_EVIDENCE_DEV==="true") fail(409,"Dua pemilik posting Finance tidak boleh aktif bersamaan.");
  const r=await db(`select count(*)::int as ready from pg_catalog.pg_class c
    where c.oid in (to_regclass('public.customer_portal_invoice_finance_events'),
      to_regclass('public.customer_portal_payment_refunds'),to_regclass('public.customer_portal_credit_notes'))
      and c.relrowsecurity and c.relforcerowsecurity and has_table_privilege(c.oid,'SELECT')`);
  if(r.rows[0]?.ready!==3)fail(409,"Migrasi Finance belum lengkap; tindakan diblokir.");
}

// Independent invoice issuance event: no fabricated payment, no worker.
export async function issuedInvoiceEvent(db,invoice,replay){
  if(process.env.CUSTOMER_PORTAL_FINANCE_MODE!=="central")return;
  await requireCentralFinanceSchema(db);
  if(!["development","test"].includes(process.env.APP_ENV)||process.env.NODE_ENV==="production"||process.env.REPLIT_DEPLOYMENT||invoice.company_id!==1)fail(409,"Jalur Finance invoice belum diverifikasi.");
  try {
    const snapshot=`select sd.id,sd.company_id,sd.customer_id,'customer_portal:invoice:'||sd.id||':issued',
      sd.doc_number,sd.invoice_number,sd.invoice_date,sd.due_date,sd.total_amount,sd.tax_amount,sd.grand_total,
      'IDR',sd.product_scope::text,(select min(l.service_scope::text) from public.sales_document_lines l where l.document_id=sd.id),
      sd.tax_rate_id,tr.tax_rate,sd.tax_treatment::text
      from public.sales_documents sd join public.tax_rules tr on tr.id=sd.tax_rate_id and tr.company_id=sd.company_id
      where sd.id=$1 and sd.company_id=1 and sd.invoice_status='invoiced'
      and sd.status::text in ('confirmed','done','completed') and sd.tax_treatment='exclusive'
      and (sd.product_scope='goods' or (sd.product_scope='jasa' and
        (select count(distinct l.service_scope) from public.sales_document_lines l where l.document_id=sd.id)=1))`;
    const columns="sales_document_id,company_id,customer_id,correlation_id,doc_number,invoice_number,invoice_date,due_date,net_amount,tax_amount,gross_amount,currency,product_scope,service_scope,tax_rule_id,tax_rate,tax_treatment";
    if(replay){
      const r=await db(`select 1 from ((${snapshot}) intersect (select ${columns} from public.customer_portal_invoice_finance_events where sales_document_id=$1)) exact`,[invoice.id]);
      if(r.rows.length!==1)fail(409,"Event invoice historis perlu rekonsiliasi.");
    }else{
      const r=await db(`insert into public.customer_portal_invoice_finance_events(${columns}) ${snapshot} returning sales_document_id`,[invoice.id]);
      if(r.rows.length!==1)fail(409,"Snapshot invoice Finance tidak valid.");
    }
  }catch(e){if(e.statusCode)throw e;fail(409,"Event invoice Finance gagal; penerbitan dibatalkan.");}
}

export async function handleAdminInvoices({ request, response, user, sendJson, sendError, invoiceId = null, postSalesInvoiceWithClient = null, verifySignedBizPortalProof = null }) {
  if (request.method === "GET" && invoiceId == null) {
    const items = await listInvoices(user, { admin: true });
    sendJson(response, 200, {
      items,
      automaticInvoiceIds: isAutomaticInvoiceDevEnabled() && items.some(item => item.id === 108 && item.companyId === 1) ? [108] : [],
    });
    return;
  }
  if (request.method === "GET" && invoiceId != null) {
    const detail = await withBillingReadSnapshot(async (db) => {
      const companies = await authorizedAdminPaymentCompanies(db,user);
      const result = await db(
        `select ${INVOICE_COLUMNS} from public.sales_documents
          where id=$1 and company_id=any($2::int[])
            and invoice_status in ('to_invoice','invoiced') for share`,
        [integer(invoiceId,"Invoice"),companies],
      );
      if (!result.rows[0]) fail(404,"Invoice tidak ditemukan.");
      const [row] = await attachReadAdjustments(db,result.rows);
      return {
        row,
        payments: await paymentsForInvoice(row.id,row.company_id,db),
        lines: await linesForInvoice(row.id,db),
      };
    });
    sendJson(response, 200, {
      ...mapInvoice(detail.row),
      paymentProof: await paymentProofForInvoice(detail.row),
      payments: detail.payments,
      lines: detail.lines,
    });
    return;
  }
  if (request.method !== "POST" || invoiceId == null) {
    sendError(response, 405, "Method tidak didukung.");
    return;
  }
  const action = text(request.body?.action);
  const automaticIssue = action === "auto_issue";
  if (action !== "mark_invoiced" && !automaticIssue) {
    sendError(response, 400, "Action invoice tidak didukung.");
    return;
  }
  if (automaticIssue && !isAutomaticInvoiceDevEnabled()) {
    fail(503, "Penerbitan invoice otomatis belum diaktifkan atau belum memenuhi pengaman DEV.");
  }
  const atomicRequested = process.env.CUSTOMER_PORTAL_ATOMIC_ACCOUNTING_POST_DEV === "true";
  let selectedCompanyId = null;
  const connect = atomicRequested ? async () => {
    // The preliminary company selection is DB-derived and read-only;
    // the entire locked Invoice/Accounting transaction uses the chosen role.
    const selected = await openDevCompanyInvoiceWriter({
      invoiceId, portalUser:user, lookupCompany:query,
    });
    selectedCompanyId = selected.companyId;
    return selected.client;
  } : null;
  const result = await withTransaction(async (db, transactionClient) => {
    const row = await loadInvoice(invoiceId, user, { db, admin: true, forUpdate: true });
    await requireCentralFinanceSchema(db);
    if (!automaticIssue && action === "mark_invoiced" &&
        isAutomaticInvoiceDevEnabled() &&
        isAutomaticInvoicePilotInvoice(row.id, row.company_id)) {
      fail(409, "Invoice QA CST-DEV #108 diproses otomatis; jalur manual dinonaktifkan untuk dokumen pilot ini.");
    }
    if (automaticIssue && !isAutomaticInvoiceCompanyAllowed(row.company_id)) {
      fail(403, "Otomatisasi invoice saat ini dibatasi untuk CST-DEV.");
    }
    // Invoice #108 and all automatic pilot invoices stay on the original
    // same-client company writer, row locks, RLS, canonical identity,
    // PostingEngine and persisted AR/GL evidence. No per-invoice Owner OTP.
    if (automaticIssue && (!isAutomaticInvoiceCompanyAllowed(row.company_id) ||
        !INVOICEABLE_STATUSES.has(row.status) || row.cancelled_at != null)) {
      fail(403, "Order tidak memenuhi kebijakan penerbitan invoice otomatis CST-DEV.");
    }
    if (process.env.APP_ENV === "development"
        && Number(row.id) === 108 && Number(row.company_id) === 1
        && row.doc_number === "QA-CST-DEV-OWNER-20261120-001"
        && (!atomicRequested
            || process.env.CUSTOMER_PORTAL_REQUIRE_POSTED_AR_EVIDENCE_DEV !== "true"
            || (automaticIssue
                ? !isAutomaticInvoiceDevEnabled()
                : process.env.CUSTOMER_PORTAL_REQUIRE_BIZPORTAL_ATTEST_DEV !== "true"))) {
      fail(503, "Invoice QA #108 belum memenuhi jalur invoice DEV yang diizinkan.");
    }
    // DEV-only: the legacy feature-OFF route used to mark Invoice issued
    // without any posted sales journal or independent AR evidence. Refuse
    // before updates, activity logs, notifications or COMMIT. Existing
    // atomic PostingEngine is unchanged and still verifies real AR when ON.
    if (process.env.APP_ENV === "development"
        && process.env.CUSTOMER_PORTAL_REQUIRE_POSTED_AR_EVIDENCE_DEV !== "true") {
      fail(503, "Penerbitan Invoice DEV memerlukan bukti AR dan jurnal posted.");
    }
    let canonicalActorId = null;
    if (process.env.CUSTOMER_PORTAL_ATOMIC_ACCOUNTING_POST_DEV === "true") {
      if (selectedCompanyId !== Number(row.company_id)) {
        fail(503, "Identitas perusahaan Invoice berubah selama pemilihan koneksi.");
      }
      // A bypass-RLS/general service DB session is not a tenant writer,
      // even after an independently signed Super Admin approval.
      await requireDirectCompanyInvoiceWriterSession(transactionClient, Number(row.company_id));
      // Protect both the first issuance and replay of an existing Invoice.
      // The Portal account alone is insufficient to grant Accounting rights.
      if (process.env.APP_ENV?.trim().toLowerCase() !== "development" ||
          process.env.CUSTOMER_PORTAL_REQUIRE_POSTED_AR_EVIDENCE_DEV !== "true") {
        fail(503, "Jalur posting Invoice atomik belum diaktifkan secara aman.");
      }
      // A valid authenticated Portal Admin session is the human boundary.
      // Canonical user status, role and company assignment are revalidated
      // under the same transaction. Auto mode does not ask for a second OTP.
      const issuerActorId = await requireCanonicalSalesInvoiceIssuer(
        db, user, Number(row.company_id),
      );
      if(invoiceReviewSnapshotRequired()){
        // Lock company tax settings and the exact tax row in this transaction.
        // The source snapshot is validated automatically; it is no longer a
        // per-invoice human approval challenge.
        await lockInvoiceTaxSourceRows(db,Number(row.company_id),Number(row.id));
        const sourceSnapshot=await readInvoiceOwnerReviewSnapshot(db,Number(row.id));
        invoiceOwnerReviewDigest(sourceSnapshot);
        if (!automaticIssue) {
          assertInvoiceReviewChallengeMatchesSource(
            request.body?.bizportalInvoiceChallenge,
            {portalUser:user,invoiceId:Number(row.id),companyId:Number(row.company_id)},
            invoiceOwnerReviewDigest(sourceSnapshot),
          );
        }
      }
      if (automaticIssue) {
        canonicalActorId = issuerActorId;
      } else {
        // Legacy dual-auth endpoint retained only for clients that have not
        // yet moved to automatic DEV issuance. New UI no longer exposes it.
        if (process.env.CUSTOMER_PORTAL_REQUIRE_BIZPORTAL_ATTEST_DEV !== "true" ||
            typeof verifySignedBizPortalProof !== "function") {
          fail(503, "Verifikasi sesi Super Admin BizPortal belum terpasang.");
        }
        let verifiedApproval = false;
        try {
          verifiedApproval = await verifySignedBizPortalProof({
            challenge: request.body?.bizportalInvoiceChallenge,
            proof: request.body?.bizportalInvoiceProof,
            portalUser: user,
            invoiceId: Number(row.id),
            companyId: Number(row.company_id),
          });
        } catch {
          fail(403, "Bukti sesi Super Admin BizPortal tidak valid.");
        }
        if (!verifiedApproval || typeof verifiedApproval.actorId !== "string" ||
            typeof verifiedApproval.email !== "string") {
          fail(403, "Sesi Super Admin BizPortal belum diverifikasi secara independen.");
        }
        canonicalActorId = await requireCanonicalSalesInvoiceOwner(
          db, verifiedApproval, Number(row.company_id),
        );
      }
    }
    if (row.invoice_status === "invoiced") {
      await requirePostedCustomerArEvidence(db, row);
      await issuedInvoiceEvent(db,row,true);
      return mapInvoice(row);
    }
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
    // DEV atomic bridge: only a trusted, company-scoped EXISTING posting owner
    // may write the journal. Then independently verify the returned journal
    // against persisted source/lines/GL and the existing AR evidence view.
    // All of this occurs BEFORE COMMIT/audit/notifications.
    const postingReceipt = await requireAtomicSalesInvoicePosting(
      db, updated.rows[0], canonicalActorId, postSalesInvoiceWithClient, transactionClient,
    );
    // Gate before COMMIT, audit or any outward notification. If the source
    // journal does not qualify, withTransaction rolls back the status/date
    // update and no customer can receive an unposted Invoice announcement.
    await requirePostedCustomerArEvidence(db, updated.rows[0]);
    if (postingReceipt) {
      // Journal+AR have already been verified in this SAME transaction.
      // A missing/out-of-scope outbox or audit is an issuance failure: rollback.
      await requireTransactionalSalesInvoiceEvidence(
        db, updated.rows[0], canonicalActorId, postingReceipt.entryId,
      );
    }
    await issuedInvoiceEvent(db,updated.rows[0],false);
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
        issuerPortalId: user.id,
        eventKey: `sales-invoice:${row.id}:invoiced`,
        type: "sales_invoice_issued",
        title: "Invoice diterbitkan",
        message: `Invoice ${mapped.invoiceNumber} diterbitkan dan menunggu pembayaran customer.`,
        payload: { invoiceStatus: "invoiced" },
      });
    return mapped;
  }, {verifyCustomerInvoiceAr: atomicRequested, connect});
  sendJson(response, 200, result);
}

/**
 * Automatic pilot after authenticated Admin OTP login.
 * Initial release is restricted to the single existing QA Order #108; expansion
 * requires a separately reviewed policy change. Only CST company_id=1 is eligible.
 * Each invoice still enters handleAdminInvoices' original locked transaction,
 * company writer, tax checks, CanonicalPostingEngine, AR/GL/audit evidence.
 */
export async function handleAutomaticInvoiceRun({
  request, response, user, sendJson, sendError, postSalesInvoiceWithClient,
}) {
  if (!isAutomaticInvoiceDevEnabled()) {
    sendError(response, 404, "Otomatisasi invoice tidak tersedia.");
    return;
  }
  if (!isEmailOtpAuthenticatedAdmin(user)) {
    sendError(response, 403, "Otomatisasi invoice hanya menerima sesi Admin hasil Email OTP.");
    return;
  }
  try {
    await requireCanonicalSalesInvoiceIssuer(query, user, 1);
  } catch {
    sendError(response, 403, "Akun Admin tidak memiliki penugasan aktif untuk CST.");
    return;
  }
  // Do not repeatedly open the company writer while the existing CST AR
  // source actor is administratively OFF. This is a read-only preflight;
  // it does not enable the actor or alter any accounting data.
  const arActor = await query(
    `select enabled
       from public.bizportal_customer_ar_source_actors_dev
      where company_id=1
        and role_name='bizportal_customer_invoice_cst_writer_dev'
      limit 2`,
  );
  if (arActor.rows.length !== 1 || arActor.rows[0].enabled !== true) {
    sendJson(response, 200, {
      enabled: true,
      companyId: 1,
      scanned: 0,
      invoiced: 0,
      blocked: true,
      results: [{
        invoiceId: 108,
        status: "blocked",
        message: "Sumber AR CST belum diaktifkan melalui jalur DBA yang berwenang.",
      }],
    });
    return;
  }
  const candidates = await query(
    `select id
       from public.sales_documents
      where id=108
        and doc_number='QA-CST-DEV-OWNER-20261120-001'
        and company_id=1
        and invoice_status='to_invoice'
        and status::text = any($1::text[])
        and cancelled_at is null
      order by created_at asc,id asc
      limit 1`,
    [[...INVOICEABLE_STATUSES]],
  );
  const results = [];
  let blocked = false;
  for (const candidate of candidates.rows) {
    const invoiceId = Number(candidate.id);
    let issued = null;
    try {
      await handleAdminInvoices({
        request: { method: "POST", body: { action: "auto_issue" } },
        response: {},
        user,
        sendJson: (_response, statusCode, body) => {
          if (statusCode !== 200) throw Object.assign(new Error("Invoice automatic response rejected."), { statusCode });
          issued = body;
        },
        sendError: (_response, statusCode, message) => {
          throw Object.assign(new Error(message), { statusCode });
        },
        invoiceId,
        postSalesInvoiceWithClient,
      });
      if (!issued || issued.invoiceStatus !== "invoiced" || !issued.invoiceNumber) {
        throw Object.assign(new Error("Penerbitan otomatis belum menghasilkan Invoice terverifikasi."), { statusCode: 422 });
      }
      results.push({ invoiceId, status: "invoiced", invoiceNumber: issued.invoiceNumber });
    } catch (error) {
      blocked = true;
      results.push({
        invoiceId,
        status: "blocked",
        message: Number.isInteger(error?.statusCode)
          ? String(error.message || "Order belum memenuhi seluruh pemeriksaan otomatis.")
          : "PostingEngine atau pemeriksaan akuntansi menolak transaksi; tidak ada invoice yang dinyatakan terbit.",
      });
      break;
    }
  }
  sendJson(response, 200, {
    enabled: true,
    companyId: 1,
    scanned: candidates.rows.length,
    invoiced: results.filter(item => item.status === "invoiced").length,
    blocked,
    results,
  });
}

// Payment approval is an authorized company Admin action, NOT another
// Owner OTP. A generic Portal Admin role cannot authorize another company.
// Row locks protect against revocation during a status transaction.
async function authorizedAdminPaymentCompanies(db,user) {
  const portalId=Number(user?.id);
  const email=typeof user?.email==="string"?user.email.trim():"";
  if(user?.role!=="admin" || !Number.isSafeInteger(portalId) || portalId<=0 || !email)
    fail(403,"Akun Admin pembayaran tidak valid.");
  const matched=await db(
    `select u.id,u.role,u.system_role,u.company_id
       from public.portal_customers pc
       join public.users u on lower(btrim(pc.email))=lower(btrim(u.email))
      where pc.id=$1
        and pc.role='admin'
        and coalesce(pc.account_status,'active')='active'
        and lower(btrim(pc.email))=lower(btrim($2))
        and u.is_active is true and u.status='active'
        and u.role in ('admin','super_admin')
      limit 2 for share of pc,u`,
    [portalId,email],
  );
  if(matched.rows.length!==1 || !matched.rows[0]?.id)
    fail(403,"Identitas Admin pembayaran tidak aktif atau tidak unik.");
  const actor=matched.rows[0],company=actor.company_id==null?null:Number(actor.company_id);
  if(actor.role==='super_admin' && actor.system_role==='super_admin' &&
     (company===null || [1,3].includes(company)))
    return company===null?[1,3]:[company];
  if(actor.role==='admin' && [1,3].includes(company)) {
    const membership=await db(
      `select id from public.portal_company_members
        where portal_customer_id=$1 and company_id=$2 and is_active=true
        limit 2 for share`,
      [portalId,company],
    );
    if(membership.rows.length===1 && membership.rows[0]?.id) return [company];
  }
  fail(403,"Admin tidak memiliki penugasan perusahaan Invoice yang aktif.");
}

// Financial DEV gate: a payment state or replay is not proof that the
// original posted Invoice/AR still agrees. Recheck the original reviewed
// source evidence and AR projection inside the SAME transaction, after
// flushing its existing deferred constraint triggers. Never write a new
// cash, bank or AR journal here; original Accounting remains the owner.
async function requirePostedPaymentArConsistency(db,invoice) {
  if(process.env.CUSTOMER_PORTAL_ATOMIC_ACCOUNTING_POST_DEV!=="true" ||
     process.env.CUSTOMER_PORTAL_REQUIRE_POSTED_AR_EVIDENCE_DEV!=="true")return;
  if(process.env.APP_ENV?.trim().toLowerCase()!=="development")
    fail(503,"Verifikasi Payment dan AR tersedia hanya pada DEV.");
  const companyId=Number(invoice?.company_id),invoiceId=Number(invoice?.id);
  if(![1,3].includes(companyId) ||
     !Number.isSafeInteger(invoiceId) || invoiceId<=0 ||
     invoice?.invoice_status!=="invoiced" ||
     !invoice?.invoice_number?.trim())
    fail(422,"Identitas Invoice untuk pencocokan Payment/AR tidak lengkap.");
  // The original reviewed AR projection is a deferred CONSTRAINT TRIGGER.
  // Fail the parent transaction rather than acknowledging a paid status
  // whose AR has not been projected and validated yet.
  await db("set constraints customer_ar_journal_source_dev, "+
           "customer_ar_journal_lines_dev, customer_ar_sales_source_dev immediate");
  const sums=await db(
    `select coalesce(sum(amount) filter (where status='paid'),0) as paid
       from public.payments
      where ref_kind='sales' and ref_id=$1`,
    [invoiceId],
  );
  const evidence=await db(
    `select invoice_id from public.bizportal_customer_ar_source_evidence_dev
      where company_id=$1 and invoice_id=$2 limit 2`,
    [companyId,invoiceId],
  );
  const arResult=await db(
    `select a.gl_entry_id,a.gross_amount,a.paid_amount,a.outstanding_amount
       from public.ar_subledger a
       join public.accounting_entries e
         on e.id=a.gl_entry_id and e.company_id=a.company_id
        and e.source='sales_invoice' and e.source_id=a.invoice_id
        and e.status='posted' and not e.is_voided and not e.is_reversed
      where a.company_id=$1 and a.invoice_id=$2
        and a.invoice_number=$3
        and a.notes='bizportal:customer-ar-source:v1'
        and a.status <> 'STALE'
      limit 2`,
    [companyId,invoiceId,invoice.invoice_number],
  );
  const cents=(v)=>Math.round(Number(v)*100);
  const gross=cents(invoice.grand_total),paid=cents(invoice.amount_paid);
  const sumPaid=cents(sums.rows[0]?.paid);
  const ar=arResult.rows[0];
  const expectedStatus=paid===gross?"paid":paid>0?"partial":"unpaid";
  if(sums.rows.length!==1 || evidence.rows.length!==1 ||
     Number(evidence.rows[0]?.invoice_id)!==invoiceId ||
     arResult.rows.length!==1 || !ar?.gl_entry_id ||
     !Number.isFinite(gross) || gross<=0 ||
     !Number.isFinite(paid) || paid<0 || paid>gross ||
     !Number.isFinite(sumPaid) || sumPaid!==paid ||
     invoice.payment_status!==expectedStatus ||
     cents(ar.gross_amount)!==gross ||
     cents(ar.paid_amount)!==paid ||
     cents(ar.outstanding_amount)!==gross-paid) {
    fail(422,"Status Payment tidak cocok dengan jurnal sumber dan AR. Transaksi dibatalkan.");
  }
}

// CP-019D: emit the canonical outbox event in the same paid/AR transaction.
// Default legacy path unchanged; central mode is source-only and fail-closed.
export async function manualFinanceEvent(db,invoice,payment,replay){
  if(process.env.CUSTOMER_PORTAL_FINANCE_MODE!=="central")return null;
  await requireCentralFinanceSchema(db);
  if(!["development","test"].includes(process.env.APP_ENV)||process.env.NODE_ENV==="production"||process.env.REPLIT_DEPLOYMENT||
      invoice.company_id!==1||!isPortalManualPayment(payment)||payment.payment_method!=="portal_manual"||
      !/^[A-Za-z0-9_-]{8,160}$/.test(payment.provider_merchant_trade_no))fail(409,"Jalur manual Finance belum terverifikasi.");
  const corr="customer_portal:payment:"+payment.id+":payment_confirmed";
  try{
    if(replay){
      const r=await db(`select id from public.customer_payment_finance_events where source_project='customer_portal'
        and source_payment_id=$1 and event_type='payment_confirmed' and correlation_id=$2 and company_id=1
        and sales_document_id=$3 and amount=$4 and currency='IDR' and payment_method='portal_manual'
        and payment_provider='portal_manual' and provider_reference=$5`,[payment.id,corr,invoice.id,payment.amount,payment.provider_merchant_trade_no]);
      if(r.rows.length!==1)fail(409,"Event pembayaran historis perlu rekonsiliasi.");
      return r.rows[0].id;
    }
    const result=await db(`insert into public.customer_payment_finance_events
      (source_project,source_payment_id,event_type,correlation_id,company_id,customer_id,sales_document_id,
       amount,currency,payment_method,payment_provider,provider_reference,paid_at,confirmed_at,schema_version,
       product_scope,service_scope,tax_rule_id,tax_rate,tax_amount,tax_treatment)
      select 'customer_portal',p.id,'payment_confirmed',$2,1,sd.customer_id,sd.id,p.amount,'IDR','portal_manual','portal_manual',
       p.provider_merchant_trade_no,p.paid_at,now(),1,sd.product_scope,
       (select min(l.service_scope::text) from public.sales_document_lines l where l.document_id=sd.id),
       sd.tax_rate_id,tr.tax_rate,sd.tax_amount,sd.tax_treatment
      from public.payments p join public.sales_documents sd on p.ref_kind='sales' and sd.id=p.ref_id and sd.company_id=p.company_id
      join public.tax_rules tr on tr.id=sd.tax_rate_id and tr.company_id=1
      where p.id=$1 and p.company_id=1 and p.status='paid' and p.paid_at is not null and p.payment_method='portal_manual'
        and sd.tax_treatment='exclusive' and sd.tax_amount>=0 and tr.tax_rate>=0
        and (sd.product_scope='goods' or (sd.product_scope='jasa' and
          (select count(distinct l.service_scope) from public.sales_document_lines l where l.document_id=sd.id)=1))
      on conflict(source_project,source_payment_id,event_type) do nothing returning id`,[payment.id,corr]);
    if(result.rows.length!==1)fail(409,"Konfigurasi atau identitas event Finance tidak valid.");
    return result.rows[0].id;
  }catch(e){if(e.statusCode)throw e;fail(409,"Event Finance tidak dapat dicatat; pembayaran tidak dikonfirmasi.");}
}

export async function handleAdminPayments({ request, response, user, sendJson, sendError, paymentId = null }) {
  if (request.method === "GET" && paymentId == null) {
    const items=await withTransaction(async(db)=>{
      const companies=await authorizedAdminPaymentCompanies(db,user);
      const installed=await hasRefundLedger(db);
      const result=await db(
        `select p.id, p.ref_kind, p.ref_id, p.ref_doc_number, p.amount, p.status, p.provider,
                p.provider_order_id, p.provider_merchant_trade_no, p.payment_method,
                p.payment_url, p.expired_at, p.paid_at, p.created_at, p.updated_at,
                s.invoice_number, s.customer_name, s.payment_status as document_payment_status,
                s.id is null as reconciliation_required
                ${installed?refundReadColumns:""}
           from public.payments p
           left join public.sales_documents s on s.id=p.ref_id and s.company_id is not distinct from p.company_id
           ${installed?refundReadJoin:""}
          where p.ref_kind='sales' and p.company_id=any($1::int[])
          order by p.created_at desc,p.id desc
          limit 500`,
        [companies],
      );
      return result.rows.map((row)=>({
        ...mapPayment(row),invoiceNumber:row.invoice_number,
        customerName:row.customer_name,documentPaymentStatus:row.document_payment_status, reconciliationRequired:row.reconciliation_required,
      }));
    });
    sendJson(response,200,{items});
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
    const allowedCompanies=await authorizedAdminPaymentCompanies(db,user);
    if(!allowedCompanies.includes(Number(invoice.company_id))) fail(403,"Admin tidak berwenang memperbarui pembayaran perusahaan Invoice ini.");
    requirePaymentCompanyMatch(payment, invoice);
    if(invoice.invoice_status!=="invoiced") fail(409,"Payment hanya dapat diproses untuk Invoice yang sudah diterbitkan.");
    await requireCentralFinanceSchema(db);
    if (payment.status === nextStatus) {
      // A paid replay is not evidence of reconciled receivables. Do not
      // certify historical drift or silently rewrite invoice totals.
      if (nextStatus === "paid") {
        await rejectRefundedReplay(db,payment.id);
        invoiceBalance(invoice, await loadPaymentTotals(db, invoice.id, invoice.company_id));
        await manualFinanceEvent(db,invoice,payment,true);
      }
      await requirePostedPaymentArConsistency(db,invoice);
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
      updatedInvoice = (await attachCreditNotes(db,updated.rows))[0];
      if (!updatedInvoice) fail(409, "Invoice tidak dapat diperbarui.");
      await manualFinanceEvent(db,updatedInvoice,payment,false);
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
    await requirePostedPaymentArConsistency(db,updatedInvoice);
    return {
      payment: mapPayment(updatedPayment.rows[0]),
      invoice: mapInvoice(updatedInvoice),
      replayed: false,
    };
  });
  sendJson(response, 200, result);
}

export async function handleCustomerPayments({ request, response, user, sendJson, sendError }) {
  if (user?.role !== "customer") fail(403,"Akses billing pelanggan diperlukan.");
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
            ${installed?refundReadColumns:""}
       from public.payments p
       ${installed?refundReadJoin:""}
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
