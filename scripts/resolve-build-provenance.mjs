const isSha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);

export function resolveBuildProvenance({ gitHead, ciSha, configuredRelease }) {
  if (gitHead && !isSha(gitHead)) throw new Error("Invalid Git HEAD for build provenance");
  if (ciSha && !isSha(ciSha)) throw new Error("Invalid CI SHA for build provenance");
  if (gitHead && ciSha && gitHead !== ciSha) throw new Error("CI SHA does not match checkout");
  const artifactReleaseId = gitHead || ciSha || null;
  const source = gitHead ? "git-head" : ciSha ? "ci-declared" : "unavailable";
  return {
    artifactReleaseId,
    source,
    configuredMarkerMatchesBuild: configuredRelease && artifactReleaseId
      ? configuredRelease === artifactReleaseId : null,
  };
}
