import React from "react";
import { afterEach, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { readServiceWorkloadCount, ServiceWorkloadBadge } from "./components/admin/ServiceWorkloadBadge";
afterEach(cleanup);
it("distinguishes unavailable workload from a verified zero and recovers without stale counts", () => {
  const { rerender } = render(<ServiceWorkloadBadge count={7} />);
  expect(screen.getByText("7")).toBeTruthy();
  rerender(<ServiceWorkloadBadge count={null} />);
  expect(screen.getByLabelText("Jumlah antrean tidak tersedia")).toBeTruthy();
  expect(screen.queryByText("7")).toBeNull();
  rerender(<ServiceWorkloadBadge count={0} />);
  expect(screen.queryByLabelText("Jumlah antrean tidak tersedia")).toBeNull();
  rerender(<ServiceWorkloadBadge count={2} />);
  expect(screen.getByText("2")).toBeTruthy();
});
it("rejects malformed summaries rather than claiming zero", () => {
  expect(readServiceWorkloadCount([])).toBe(0);
  expect(readServiceWorkloadCount([{pending: 2},{pending: 4}])).toBe(6);
  for (const invalid of [null, {}, [null], [{}], [{pending:"2"}], [{pending:-1}], [{pending:1.5}], [{pending:Number.MAX_SAFE_INTEGER},{pending:1}]]) {
    expect(readServiceWorkloadCount(invalid)).toBeNull();
  }
});
