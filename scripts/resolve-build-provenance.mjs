const isSha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);

export function resolveBuildProvenance({
  gitHead, ciSha, configuredRelease,
  checkoutState = gitHead ? "clean" : "git-unavailable",
}) {
  if (gitHead && !isSha(gitHead)) throw new Error("Invalid Git HEAD for build provenance");
  if (ciSha && !isSha(ciSha)) throw new Error("Invalid CI SHA for build provenance");
  if (gitHead && ciSha && gitHead !== ciSha) throw new Error("CI SHA does not match checkout");
  if (ciSha && ["modified", "inspection-failed", "invalid-head"].includes(checkoutState)) {
    throw new Error("CI checkout is not verifiable: " + checkoutState);
  }

  const verifiedCheckout = checkoutState === "clean" && Boolean(gitHead);
  const declaredOnly = !verifiedCheckout && Boolean(ciSha) &&
    ["git-unavailable", "root-mismatch"].includes(checkoutState);
  const artifactReleaseId = verifiedCheckout ? gitHead : declaredOnly ? ciSha : null;
  const source = verifiedCheckout ? "git-head" : declaredOnly ? "ci-declared" : "unavailable";
  const configuredMarkerStatus = !configuredRelease ? "missing"
    : !isSha(configuredRelease) ? "invalid"
    : !artifactReleaseId ? "unverifiable"
    : configuredRelease === artifactReleaseId ? "match" : "mismatch";

  return {
    artifactReleaseId, source, checkoutState, configuredMarkerStatus,
    configuredMarkerMatchesBuild: configuredMarkerStatus === "match" ? true
      : configuredMarkerStatus === "mismatch" ? false : null,
  };
}
