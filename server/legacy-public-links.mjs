// Explicit capability endpoints; no proxy, external transport, or schema mutation.
const FEEDBACK_TOKEN = /^[a-f0-9]{64}$/;
const SHORT_CODE = /^[A-Z0-9]{8,32}$/;
const TARGET_PATH = /^\/(?:customer-feedback|purchase-request|vendor-invoice|goods-receipt|customer-data-form|order-track|customer-invoice|vendor-job|vendor-po-accept|fulfillment|admin-review|payment-proof|escrow-confirm|track-produk|product-approve|shipment-selection|mkt-vendor-quote|mkt-vendor-po|vendor-tracking|ocean-freight-vendor-form|ocean-freight-quote)\/[A-Za-z0-9_-]{1,256}$/;
const fail = (status, error, extra = {}) => ({ status, value: { error, ...extra } });
const ok = (value) => ({ status: 200, value });

export function matchLegacyPublicLink(pathname) {
  const match = /^\/api\/(customer-feedback|customer-data|purchase-mini|q)\/([^/]+)$/.exec(pathname);
  return match ? { family: match[1], key: match[2] } : null;
}

export function safeShortTarget(value, configuredOrigin) {
  if (typeof value !== "string" || /[\\\s%?#]/.test(value)) return null;
  if (value.startsWith("/")) return TARGET_PATH.test(value) ? value : null;
  if (!configuredOrigin) return null;
  try {
    const origin = new URL(configuredOrigin);
    const url = new URL(value);
    if (origin.protocol !== "https:" || url.origin !== origin.origin || url.username || url.password) return null;
    return TARGET_PATH.test(url.pathname) && value === url.origin + url.pathname ? url.pathname : null;
  } catch { return null; }
}

export async function handleLegacyPublicLink({ pool, family, key, method, body, configuredOrigin }) {
  if (family === "customer-feedback") {
    if (!FEEDBACK_TOKEN.test(key)) return fail(404, "Link tidak ditemukan.");
    if (!["GET", "POST"].includes(method)) return fail(405, "Metode tidak diizinkan.");
    if (method === "POST" && (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(k => !["rating", "feedback"].includes(k)) ||
      !Number.isInteger(body.rating) || body.rating < 1 || body.rating > 5 ||
      (body.feedback != null && (typeof body.feedback !== "string" || body.feedback.length > 4000)))) {
      return fail(400, "Rating atau feedback tidak valid.");
    }
    const client = await pool.connect();
    try {
      await client.query("begin");
      const { rows: [row] } = await client.query(
        "select token,order_number,customer_name,service_type,completed_at,status,rating,feedback,submitted_at,(expires_at is not null and expires_at <= clock_timestamp()) as expired from public.customer_feedback_links where token=$1 for update", [key]);
      let outcome;
      if (!row) outcome = fail(404, "Link tidak ditemukan.");
      else if (row.expired) outcome = fail(410, "Link sudah kedaluwarsa.");
      else if (!["pending", "submitted"].includes(row.status)) outcome = fail(409, "Status formulir tidak valid.");
      else if (method === "GET") outcome = ok({
        token: row.token, orderNumber: row.order_number, customerName: row.customer_name,
        serviceType: row.service_type, completedAt: row.completed_at, status: row.status,
        rating: row.rating, feedback: row.feedback
      });
      else if (row.status !== "pending" || row.submitted_at) outcome = fail(409, "Feedback sudah pernah dikirim.", { alreadySubmitted: true });
      else {
        const result = await client.query(
          "update public.customer_feedback_links set rating=$2,feedback=$3,status='submitted',submitted_at=clock_timestamp() where token=$1 and status='pending' and submitted_at is null and (expires_at is null or expires_at > clock_timestamp())", [key, body.rating, body.feedback?.trim() || null]);
        outcome = result.rowCount === 1 ? ok({ success: true }) : fail(410, "Link sudah kedaluwarsa.");
      }
      await client.query("commit");
      return outcome;
    } catch (error) { await client.query("rollback"); throw error; }
    finally { client.release(); }
  }
  if (family !== "q") return fail(404, "Link tidak ditemukan.");
  if (method !== "GET") return fail(405, "Metode tidak diizinkan.");
  if (!SHORT_CODE.test(key)) return fail(404, "Link tidak ditemukan.");
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows: [row] } = await client.query(
      "select target_url,(expires_at is not null and expires_at <= clock_timestamp()) as expired from public.short_links where code=$1 for update", [key]);
    const targetUrl = row && !row.expired ? safeShortTarget(row.target_url, configuredOrigin) : null;
    let outcome = !row ? fail(404, "Link tidak ditemukan.") : row.expired ? fail(410, "Link sudah kedaluwarsa.") : fail(404, "Target link tidak valid.");
    if (targetUrl) {
      const result = await client.query("update public.short_links set hit_count=hit_count+1 where code=$1 and (expires_at is null or expires_at > clock_timestamp())", [key]);
      outcome = result.rowCount === 1 ? ok({ targetUrl }) : fail(410, "Link sudah kedaluwarsa.");
    }
    await client.query("commit");
    return outcome;
  } catch (error) { await client.query("rollback"); throw error; }
  finally { client.release(); }
}
