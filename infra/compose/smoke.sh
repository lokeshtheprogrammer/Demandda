#!/usr/bin/env bash
set -euo pipefail

export POSTGRES_PASSWORD=compose-fixture-only
export COMPOSE_PROJECT_NAME=demandda-ci
export MINIO_ROOT_USER=local-minio-admin
export MINIO_ROOT_PASSWORD=local-minio-password-change-me
compose=(docker compose -f infra/compose/compose.yaml --profile application --profile object-storage)
trap '"${compose[@]}" down --volumes' EXIT

docker version
docker compose version
"${compose[@]}" config --quiet
"${compose[@]}" build
"${compose[@]}" up -d --wait --wait-timeout 120
"${compose[@]}" run --rm --no-deps -e MIGRATION_DATABASE_URL=postgresql://demandda_admin:compose-fixture-only@postgres:5432/demandda api node packages/db/node_modules/prisma/build/index.js migrate deploy --config packages/db/prisma.config.ts

check_app() {
  curl --fail --silent --show-error http://127.0.0.1:4000/api/v1/health | grep -F '"status":"ok"'
  test "$(curl --silent --output /dev/null --write-out '%{http_code}' http://127.0.0.1:4000/api/v1/ready)" = 503
  curl --fail --silent --show-error http://127.0.0.1:3000/login | grep -F 'Workspace sign-in is unavailable' >/dev/null
}
check_app
"${compose[@]}" run --rm --no-deps -e MINIO_ROOT_USER -e MINIO_ROOT_PASSWORD api node infra/compose/minio-smoke.mjs

"${compose[@]}" exec -T redis redis-cli ping | grep -Fx PONG
"${compose[@]}" exec -T redis redis-cli set demandda:smoke survived
"${compose[@]}" exec -T postgres psql -U demandda_admin -d demandda -v ON_ERROR_STOP=1 \
  -c "CREATE TABLE demandda_smoke (id integer PRIMARY KEY); INSERT INTO demandda_smoke VALUES (1);"
"${compose[@]}" stop --timeout 20
"${compose[@]}" up -d --wait --wait-timeout 120
"${compose[@]}" exec -T redis redis-cli get demandda:smoke | grep -Fx survived
"${compose[@]}" exec -T postgres psql -U demandda_admin -d demandda -v ON_ERROR_STOP=1 -At \
  -c 'SELECT id FROM demandda_smoke' | grep -Fx 1
check_app
"${compose[@]}" run --rm --no-deps -e MINIO_ROOT_USER -e MINIO_ROOT_PASSWORD -e MINIO_EXPECT_PERSISTED=1 api node infra/compose/minio-smoke.mjs
