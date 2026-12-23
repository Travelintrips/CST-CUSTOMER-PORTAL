#!/usr/bin/env bash
# Optional VPS browser acceptance. Reuse certified unchanged frontend bytes.
# The browser, app and database share a network-none namespace, no host ports.
set -euo pipefail
repo="$(git rev-parse --show-toplevel)"
deps="${CP054_NODE_MODULES:-$repo/node_modules}"
ui_image="${CP054_UI_IMAGE:?Set exact certified frontend image SHA}"
browser_image="${CP054_BROWSER_IMAGE:?Set local QA browser image}"
pg_image="${CP054_PG_IMAGE:-postgres:16-alpine}"
[[ "$ui_image" =~ ^sha256:[a-f0-9]{64}$ ]]
test -d "$deps"; test -d "$repo/node_modules"
for image in "$ui_image" "$browser_image" "$pg_image"; do docker image inspect "$image" >/dev/null; done
assets="$(mktemp -d /tmp/cp054-ui-assets.XXXXXX)"
evidence="$(mktemp -d /tmp/cp054-ui-evidence.XXXXXX)"
stage=""; db_id=""
cleanup() {
  if [ -n "$stage" ]; then docker rm -f "$stage" >/dev/null 2>&1 || true; fi
  if [ -n "$db_id" ]; then docker rm -f "$db_id" >/dev/null 2>&1 || true; fi
  rm -rf -- "$assets"
}
trap cleanup EXIT
stage="$(docker create --network none "$ui_image")"
docker cp "$stage:/app/dist/public/." "$assets/"
docker rm "$stage" >/dev/null; stage=""
chmod 755 "$assets"
uid="$(docker run --rm --network none --entrypoint id "$browser_image" -u)"
chown "$uid" "$evidence"; chmod 700 "$evidence"
echo "CP054_EVIDENCE_DIR=$evidence"
db_id="$(docker run --pull never -d --network none --tmpfs /var/lib/postgresql/data:rw,size=128m,mode=1777 \
  -e POSTGRES_USER=cp054_fixture -e POSTGRES_PASSWORD=cp054-fixture-only -e POSTGRES_DB=cp054_fixture "$pg_image")"
test "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$db_id")" = none
test "$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$db_id")" = '{}'
ready=0
for i in $(seq 1 80); do
  if docker exec "$db_id" pg_isready -h 127.0.0.1 -U cp054_fixture -d cp054_fixture -q >/dev/null 2>&1; then ready=1; break; fi
  sleep 0.25
done
test "$ready" = 1
docker run --pull never --rm --network "container:$db_id" --entrypoint node -w /qa \
  -v "$repo:/qa:ro" -v "$deps:/qa/node_modules:ro" -v "$assets:/qa-assets:ro" -v "$evidence:/qa-evidence" \
  -e CP054_ISOLATED=1 -e APP_ENV=test -e NODE_ENV=test -e CP054_BROWSER_ONLY=1 \
  -e CP056_ADJUSTMENT_ONLY="${CP056_ADJUSTMENT_ONLY:-0}" -e CP054_BROWSER_ROLE_FILTER="${CP054_BROWSER_ROLE_FILTER:-}" \
  -e SUPABASE_DATABASE_URL_DEV=postgresql://cp054_fixture:cp054-fixture-only@127.0.0.1:5432/cp054_fixture \
  "$browser_image" scripts/tests/cp054-finance-role-http.postgres-test.mjs
