import { inspectPublicProduction } from "../server/public-monitor.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export async function waitForStableRelease(check, { attempts = 40, consecutiveRequired = 3, delayMs = 10000, deadlineMs = 480000, pause = sleep, now = Date.now, log = console.log } = {}) {
  const deadline = now() + deadlineMs;
  let consecutive = 0;
  for (let attempt = 1; attempt <= attempts && now() < deadline; attempt++) {
    const result = await check();
    consecutive = result.ok ? consecutive + 1 : 0;
    log(JSON.stringify({ attempt, consecutive, ...result }));
    if (consecutive >= consecutiveRequired && now() < deadline) return true;
    if (attempt < attempts && now() < deadline) await pause(delayMs);
  }
  return false;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  const origin = "https://cstlogistic.co.id";
  const expectedRelease = process.env.GITHUB_SHA;
  if (!["availability", "release-only", "release", "stable"].includes(mode)) {
    console.error("Invalid production monitor mode");
    process.exitCode = 1;
  } else if (mode === "stable") {
    const passed = await waitForStableRelease(() => inspectPublicProduction({origin, expectedRelease, mode:"release"}));
    if (!passed) process.exitCode = 1;
  } else {
    const result = await inspectPublicProduction({ origin, expectedRelease, mode });
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  }
}
