import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { requiresInternalVendorAssignment as requires } from "./internal-vendor-quote-readiness";

const quote = { status: "invited", isInternalVendor: true,
  hasVendorPhone: false, hasActiveVendorAccount: false };

describe("Admin internal vendor contact readiness (read-only)", () => {
  it("flags pending internal quotation states with both contact indicators false", () => {
    for (const status of ["invited", "opened", "requote_requested"])
      expect(requires({ ...quote, status })).toBe(true);
  });
  it("does not flag an internal quotation with either contact indicator present", () => {
    expect(requires({ ...quote, hasVendorPhone: true })).toBe(false);
    expect(requires({ ...quote, hasActiveVendorAccount: true })).toBe(false);
  });
  it("does not confuse absent legacy metadata with a confirmed contact gap", () => {
    expect(requires({ ...quote, hasVendorPhone: undefined })).toBe(false);
    expect(requires({ ...quote, hasActiveVendorAccount: undefined })).toBe(false);
  });
  it("does not flag external or unspecified vendor types", () => {
    expect(requires({ ...quote, isInternalVendor: false })).toBe(false);
    expect(requires({ ...quote, isInternalVendor: undefined })).toBe(false);
  });
  it("does not flag completed or submitted quotations", () => {
    for (const status of ["submitted", "selected", "rejected", "expired", "cancelled"])
      expect(requires({ ...quote, status })).toBe(false);
  });
  it("keeps RFQ GET read-only and returns indicators, not contact values", () => {
    const src = readFileSync(join(process.cwd(), "server/marketplace-service.mjs"), "utf8");
    const start = src.indexOf("const quotes = pathname.match(");
    const end = src.indexOf("const deal = pathname.match(", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const route = src.slice(start, end);
    expect(route).toContain('request.method === "GET"');
    expect(route).toContain("where q.rfq_id=$1");
    expect(route).toContain("pc.account_status='active'");
    expect(route).toContain("nullif(btrim(s.contact_email),'') is not null");
    expect(route).toContain("hasVendorPhone: r.has_vendor_phone === true");
    expect(route).toContain("hasActiveVendorAccount: r.has_active_vendor_account === true");
    const payload = route.slice(route.indexOf("response._sendJson"));
    expect(payload).not.toMatch(/r\.(?:phone|contact_email|token|token_hash)\b/);
    expect(route).not.toMatch(/\b(?:insert into|update public|delete from)\b/i);
  });
  it("preserves the existing internal quote and PO forms", () => {
    const ui = readFileSync(join(process.cwd(), "src/pages/admin/MarketplaceOperations.tsx"), "utf8");
    expect(ui).toContain("requiresInternalVendorAssignment(quote)");
    expect(ui).toContain("Status undangan belum membuktikan pengiriman.");
    expect(ui).toContain("<InternalVendorQuoteDevForm");
    expect(ui).toContain("<InternalVendorPoAcceptDevForm");
  });
});
