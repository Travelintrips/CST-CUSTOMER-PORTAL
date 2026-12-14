#!/usr/bin/env bash
# CI-only: produce an image archive. No deploy, registry push, or live database.
set -euo pipefail
umask 077
: "${GITHUB_ACTIONS:?CI required}"
: "${GITHUB_SHA:?CI source SHA required}"
: "${GITHUB_RUN_ID:?CI run ID required}"
: "${GITHUB_EVENT_NAME:?CI event required}"
test "$GITHUB_ACTIONS" = true
test "$GITHUB_REPOSITORY" = Travelintrips/CST-CUSTOMER-PORTAL
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
[[ "$GITHUB_RUN_ID" =~ ^[0-9]+$ ]]
test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
test -z "$(git status --porcelain)"
test "$(uname -m)" = x86_64
out="${1:?absolute output directory required}"
[[ "$out" = /* ]]
test ! -e "$out"
mkdir -p "$out"
tag="cst-customer-portal-dev:ci-$GITHUB_SHA"
docker build --platform linux/amd64 --pull=false \
  --build-arg DEV_RELEASE_SHA="$GITHUB_SHA" \
  --label org.opencontainers.image.revision="$GITHUB_SHA" \
  -f Dockerfile.dev-vps -t "$tag" .
test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
test -z "$(git status --porcelain)"
test "$(docker image inspect -f '{{.Os}}/{{.Architecture}}' "$tag")" = linux/amd64
for file in server/index.mjs server/billing-operations.mjs server/marketplace-service.mjs server/dev-auto-invoice-status.mjs scripts/start-dev-vps.mjs; do
  expected="$(git show "$GITHUB_SHA:$file" | sha256sum | cut -d' ' -f1)"
  actual="$(docker run --rm --pull never --network none --read-only \
    --cap-drop ALL --security-opt no-new-privileges --entrypoint sha256sum "$tag" "/app/$file" | cut -d' ' -f1)"
  test "$actual" = "$expected"
done
image_id="$(docker image inspect -f '{{.Id}}' "$tag")"
docker save --platform linux/amd64 "$tag" | gzip -1 > "$out/dev-image.tar.gz"
python3 - "$out" "$tag" "$image_id" <<'PY'
import hashlib,json,os,sys,tarfile
from pathlib import Path
out=Path(sys.argv[1])
with (out/"dev-image.tar.gz").open("rb") as f:
    sha=hashlib.file_digest(f,"sha256").hexdigest()
# Docker's daemon ID may be an index digest; derive the portable config
# digest from the selected platform archive, not the daemon's ID.
with tarfile.open(out/"dev-image.tar.gz", "r:gz") as tar:
    entries=json.load(tar.extractfile("manifest.json"))
    assert len(entries)==1 and entries[0]["RepoTags"]==[sys.argv[2]]
    config=tar.getmember(entries[0]["Config"])
    assert config.isfile() and config.size <= 2*1024*1024
    config_digest="sha256:"+hashlib.sha256(tar.extractfile(config).read()).hexdigest()
m={"schema":1,"repository":os.environ["GITHUB_REPOSITORY"],
   "sourceSha":os.environ["GITHUB_SHA"],"runId":os.environ["GITHUB_RUN_ID"],
   "event":os.environ["GITHUB_EVENT_NAME"],"platform":"linux/amd64",
   "tag":sys.argv[2],"daemonImageId":sys.argv[3],"configDigest":config_digest,"archiveSha256":sha}
(out/"image-provenance.json").write_text(json.dumps(m,indent=2)+"\n")
PY
python3 scripts/verify-dev-ci-image.py --directory "$out" --source-sha "$GITHUB_SHA" \
  --run-id "$GITHUB_RUN_ID" --event "$GITHUB_EVENT_NAME"

# Exercise the actual exported archive on the ephemeral hosted CI daemon.
# The producer has already established exact checkout and GitHub CI identity.
docker image rm "$tag" >/dev/null
if docker image inspect "$tag" >/dev/null 2>&1; then
  echo "CI round-trip requires the original image tag to be absent" >&2
  exit 1
fi
docker image load --platform linux/amd64 --input "$out/dev-image.tar.gz" >/dev/null
python3 -B scripts/verify-loaded-dev-ci-image.py --directory "$out" --source-sha "$GITHUB_SHA"
echo "PASS_CI_IMAGE_ROUNDTRIP"
