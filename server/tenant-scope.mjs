// Query-bound tenant policy for direct pg connections. A company-owned row
// always requires a current active membership, even if the former owner ID or
// email matches. Email is a legacy fallback only for entirely unassigned rows.
const identifier = /^[a-z_][a-z0-9_]*$/;
function column(alias, name) {
  if (!identifier.test(name) || (alias && !identifier.test(alias))) throw Error("Invalid tenant column");
  return alias ? alias + "." + name : name;
}
function placeholder(n) {
  if (!Number.isInteger(n) || n <= 0 || n > 32) throw Error("Invalid tenant parameter");
  return "$" + n;
}

export function tenantScopeSql({
  alias = "", owner = "portal_customer_id", legacyOwner = null, emails = [],
  customerParam = 1, emailParam = 2, companyParam = 3,
} = {}) {
  const company = column(alias, "company_id");
  const customer = placeholder(customerParam), companies = placeholder(companyParam);
  const primary = owner ? column(alias, owner) : null;
  const legacy = legacyOwner ? column(alias, legacyOwner) : null;
  const personal = [];
  if (primary) personal.push(primary + " = " + customer);
  if (legacy) personal.push("(" + (primary ? primary + " is null and " : "") + legacy + " = " + customer + ")");
  if (emails.length) {
    const email = placeholder(emailParam);
    const unassigned = [primary, legacy].filter(Boolean).map(c => c + " is null");
    const matches = emails.map(c => "lower(nullif(trim(" + column(alias, c) + "), '')) = lower(nullif(trim(" + email + "::text), ''))");
    personal.push("(" + [...unassigned, "(" + matches.join(" or ") + ")"].join(" and ") + ")");
  }
  if (!personal.length) throw Error("Tenant policy requires an ownership path");
  return "((" + company + " is not null and " + company + " = any(" + companies + "::int[]) and " +
    company + " in (select tenant_member.company_id from public.portal_company_members tenant_member " +
    "where tenant_member.portal_customer_id = " + customer + " and tenant_member.is_active = true)) or (" +
    company + " is null and (" + personal.join(" or ") + ")))";
}
