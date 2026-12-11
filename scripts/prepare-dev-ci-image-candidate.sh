#!/usr/bin/env bash
# Opt-in DEV delivery path; use the existing certified release process.
# Never use PR artifacts, change credentials, start services or bypass QA.
set -euo pipefail
umask 077
sha="${1:?certified source SHA required}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]]
test "$(git rev-parse HEAD)" = "$sha"
test -z "$(git status --porcelain)"
work="$(mktemp -d /var/tmp/cst-dev-ci-image.XXXXXX)"
trap 'rm -rf -- "$work"' EXIT
tag="cst-customer-portal-dev:ci-$sha"
python3 -B scripts/fetch-dev-ci-image.py --source-sha "$sha" --output "$work/verified"
test "$(git rev-parse HEAD)" = "$sha"
test -z "$(git status --porcelain)"
timeout 240 docker image load --platform linux/amd64 --input "$work/verified/dev-image.tar.gz" >/dev/null
verified="$(python3 -B scripts/verify-loaded-dev-ci-image.py --directory "$work/verified" --source-sha "$sha")"
image_id="$(python3 -c 'import sys,json; d=json.load(sys.stdin); assert d["status"]=="PASS_LOADED_CI_IMAGE"; print(d["loadedImageId"])' <<< "$verified")"
[[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]]
printf '%s\n' "$verified"
test "$(git rev-parse HEAD)" = "$sha"
test -z "$(git status --porcelain)"
remote="$(GIT_TERMINAL_PROMPT=0 timeout 30 git ls-remote origin refs/heads/dev-vps-certified | cut -f1)"
test "$remote" = "$sha"
# Tag only after archive, runtime config, bytes, and source identity checks.
# Existing deployer owns local/rollback tags and all service mutations.
test "$(docker image inspect --format '{{.Id}}' "$tag")" = "$image_id"
docker tag "$image_id" cst-customer-portal-dev:candidate
test "$(docker image inspect --format '{{.Id}}' cst-customer-portal-dev:candidate)" = "$image_id"
echo "[dev-deploy] Verified official CI image prepared for existing deployment gates"
