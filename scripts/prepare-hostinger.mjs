import path from "node:path";
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolveBuildProvenance } from "./resolve-build-provenance.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const outputDir = path.join(repoRoot, "dist");
const publicDir = path.join(outputDir, "public");
const serverSource = path.join(repoRoot, "server");
const serverOutput = path.join(outputDir, "server");
const provenanceFile = path.join(outputDir, "release-provenance.json");
// Clear old metadata before any packaging preflight can fail.
await rm(provenanceFile, { force: true });
const rootPackage = JSON.parse(
  await readFile(path.join(repoRoot, "package.json"), "utf8"),
);

async function assertDirectory(dir, label) {
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) throw new Error(`${label} is not a directory: ${dir}`);
  } catch (error) {
    if (error instanceof Error && error.message.includes("is not a directory")) throw error;
    throw new Error(`${label} is missing: ${dir}`);
  }
}

await assertDirectory(publicDir, "Customer Portal frontend build");
await assertDirectory(serverSource, "Customer Portal server source");

let releaseId = process.env.PORTAL_RELEASE_ID || process.env.GITHUB_SHA || "";
if (!releaseId) {
  try {
    releaseId = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    releaseId = "";
  }
}
releaseId ||= "unknown";

// Record build provenance independently of the legacy configured release marker.
let gitHead = "";
let checkoutState = "git-unavailable";
const gitOptions = {
  cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
};
try {
  const checkoutRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], gitOptions).trim();
  if (path.resolve(checkoutRoot) !== path.resolve(repoRoot)) {
    checkoutState = "root-mismatch";
  } else {
    checkoutState = "inspection-failed";
    gitHead = execFileSync("git", ["rev-parse", "HEAD"], gitOptions).trim();
    if (!/^[a-f0-9]{40}$/.test(gitHead)) {
      checkoutState = "invalid-head";
      gitHead = "";
    } else {
      const status = execFileSync("git", ["status", "--porcelain", "--untracked-files=normal"], gitOptions);
      checkoutState = status.trim() ? "modified" : "clean";
    }
  }
} catch {
  // Keep the specific failure state; do not log command output.
}
const provenance = resolveBuildProvenance({
  gitHead, checkoutState,
  ciSha: process.env.GITHUB_SHA,
  configuredRelease: process.env.PORTAL_RELEASE_ID,
});
await rm(serverOutput, { recursive: true, force: true });
await cp(serverSource, serverOutput, { recursive: true });

const runtimeEntry = `import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSecrets } from "./server/secret-bootstrap.mjs";

const runtimeDir = path.dirname(fileURLToPath(import.meta.url));

process.env.NODE_ENV ||= "production";
process.env.APP_ENV ||= "production";
process.env.CUSTOMER_PORTAL_PUBLIC_DIR ||=
  path.join(runtimeDir, "public");
process.env.PORTAL_RELEASE_ID ||= ${JSON.stringify(releaseId)};

await loadSecrets(process.env);
await import("./server/index.mjs");
`;

await writeFile(path.join(outputDir, "index.js"), runtimeEntry, "utf8");
await writeFile(
  path.join(outputDir, "package.json"),
  JSON.stringify({
    private: true,
    type: "module",
    engines: rootPackage.engines,
    dependencies: rootPackage.dependencies,
  }, null, 2) + "\n",
  "utf8",
);

await writeFile(provenanceFile, JSON.stringify(provenance, null, 2) + "\n", "utf8");

console.log("Prepared Hostinger Customer Portal bundle in ./dist");
console.log("Build provenance (diagnostic only)", JSON.stringify(provenance));
