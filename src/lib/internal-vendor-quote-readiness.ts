/** Admin-only contact readiness. No authorization or delivery claim. */
export type VendorQuoteReachability = {
  status: string;
  isInternalVendor?: boolean;
  hasVendorPhone?: boolean;
  hasActiveVendorAccount?: boolean;
};

export function requiresInternalVendorAssignment(quote: VendorQuoteReachability): boolean {
  return quote.isInternalVendor === true &&
    quote.hasVendorPhone === false &&
    quote.hasActiveVendorAccount === false &&
    ["invited", "opened", "requote_requested"].includes(quote.status);
}
