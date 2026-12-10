import { test } from "node:test";
import assert from "node:assert/strict";
import { compareRelease } from "../check-commercial-release.mjs";

const expected = "a".repeat(40);
const older = "b".repeat(40);
test("accept exact expected release", () => {
  assert.deepEqual(compareRelease(expected, JSON.stringify({ releaseId: expected })),
    { ok: true, reason: "release-match", expected, actual: expected });
});
test("report older release without marking it healthy", () => {
  assert.deepEqual(compareRelease(expected, JSON.stringify({ releaseId: older })),
    { ok: false, reason: "release-drift", expected, actual: older });
});
test("reject missing expected SHA", () => {
  assert.equal(compareRelease(undefined, "{}").reason, "invalid-expected-release");
});
test("reject unavailable or malformed response", () => {
  assert.equal(compareRelease(expected, "<html>unavailable</html>").reason, "invalid-release-response");
});
test("reject missing or invalid marker without logging response body", () => {
  for (const value of [null, {}, { releaseId: "unknown" }, { releaseId: 12 }]) {
    assert.deepEqual(compareRelease(expected, JSON.stringify(value)),
      { ok: false, reason: "missing-or-invalid-release", expected });
  }
});
