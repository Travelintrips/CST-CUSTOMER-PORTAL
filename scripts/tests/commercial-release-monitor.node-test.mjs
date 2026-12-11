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

import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("CLI exit codes distinguish match, drift and malformed responses", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "release-monitor-"));
  const cli = fileURLToPath(new URL("../check-commercial-release.mjs", import.meta.url));
  const file = path.join(dir, "response.json");
  try {
    for (const [body, status, reason] of [
      [JSON.stringify({ releaseId: expected }), 0, "release-match"],
      [JSON.stringify({ releaseId: older }), 1, "release-drift"],
      ["invalid-body-canary", 1, "invalid-release-response"],
    ]) {
      writeFileSync(file, body);
      const result = spawnSync(process.execPath, [cli, file], {
        encoding: "utf8", env: { ...process.env, GITHUB_SHA: expected },
      });
      assert.equal(result.status, status);
      assert.equal(JSON.parse(result.stdout).reason, reason);
      assert.equal(result.stdout.includes("invalid-body-canary"), false);
      assert.equal(result.stderr.includes("invalid-body-canary"), false);
    }
    rmSync(file);
    const missing = spawnSync(process.execPath, [cli, file], {
      encoding: "utf8", env: { ...process.env, GITHUB_SHA: expected },
    });
    assert.equal(missing.status, 1);
    assert.equal(JSON.parse(missing.stdout).reason, "release-response-unavailable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
