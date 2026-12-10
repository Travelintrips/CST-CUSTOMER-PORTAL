import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const isCommit = (value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);

export function compareRelease(expected, body) {
  if (!isCommit(expected)) return { ok: false, reason: "invalid-expected-release" };
  let actual;
  try {
    actual = JSON.parse(body)?.releaseId;
  } catch {
    return { ok: false, reason: "invalid-release-response", expected };
  }
  if (!isCommit(actual)) return { ok: false, reason: "missing-or-invalid-release", expected };
  return { ok: actual === expected, reason: actual === expected ? "release-match" : "release-drift", expected, actual };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let result;
  try {
    result = compareRelease(process.env.GITHUB_SHA, readFileSync(process.argv[2], "utf8"));
  } catch {
    result = { ok: false, reason: "release-response-unavailable" };
  }
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
