#!/usr/bin/env bash
# Real HTTP + PostgreSQL, no external network or published ports, no inherited secrets.
set -euo pipefail
repo="$(git rev-parse --show-toplevel)"
deps="${CP054_NODE_MODULES:-$repo/node_modules}"
test -d "$deps"
pg_image="${CP054_PG_IMAGE:-postgres:16-alpine}"
node_image="${CP054_NODE_IMAGE:-node:22-bookworm}"
for image in "$pg_image" "$node_image"; do
  if ! docker image inspect "$image" >/dev/null 2>&1; then docker pull "$image"; fi
done
db_id=""
cleanup() {
  if [ -n "$db_id" ]; then docker rm -f "$db_id" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
db_id="$(docker run --pull never -d --network none --memory 400m --cpus 1 \
  --tmpfs /var/lib/postgresql/data:rw,size=128m,mode=1777 \
  -e POSTGRES_USER=cp054_fixture -e POSTGRES_PASSWORD=cp054-fixture-only -e POSTGRES_DB=cp054_fixture "$pg_image")"
test "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$db_id")" = none
test "$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$db_id")" = '{}'
ready=0
for i in $(seq 1 80); do
  if docker exec "$db_id" pg_isready -h 127.0.0.1 -U cp054_fixture -d cp054_fixture -q >/dev/null 2>&1; then ready=1; break; fi
  sleep 0.25
done
test "$ready" = 1
docker run --pull never --rm --network "container:$db_id" --memory 512m --cpus 1 \
  -v "$repo:/app:ro" -v "$deps:/app/node_modules:ro" -w /app \
  -e CP054_ISOLATED=1 -e APP_ENV=test -e NODE_ENV=test -e CP056_ADJUSTMENT_ONLY="${CP056_ADJUSTMENT_ONLY:-0}" -e CP055_SERVICE_ONLY="${CP055_SERVICE_ONLY:-0}" \
  -e SUPABASE_DATABASE_URL_DEV=postgresql://cp054_fixture:cp054-fixture-only@127.0.0.1:5432/cp054_fixture \
  "$node_image" node scripts/tests/cp054-finance-role-http.postgres-test.mjs
